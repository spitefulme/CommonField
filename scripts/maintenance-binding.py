#!/usr/bin/env python3
"""Private installation binding for the schema-24 maintenance procedure."""
import hashlib
import fcntl
import json
import os
from pathlib import Path
import secrets
import stat
import subprocess
import sys
import time


def require(condition):
    if not condition:
        raise ValueError("installation binding")


def docker(*args, env=None):
    # Compose config and inspect may contain private input values. Never echo them.
    return subprocess.check_output(["docker", *args], stderr=subprocess.DEVNULL, timeout=30, env=env)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def read_input(path):
    path = Path(path)
    require(path.is_absolute() and path.resolve(strict=True) == path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        before = os.fstat(stream.fileno())
        require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1)
        value = hashlib.file_digest(stream, "sha256").hexdigest()
        after = os.fstat(stream.fileno())
        require((before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) ==
                (after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns))
    require(path.stat() == after)
    parent = path.parent.stat()
    return {"path": str(path), "sha256": value, "mode": stat.S_IMODE(after.st_mode),
            "uid": after.st_uid, "gid": after.st_gid, "device": after.st_dev, "inode": after.st_ino,
            "parentDevice": parent.st_dev, "parentInode": parent.st_ino,
            "parentMode": stat.S_IMODE(parent.st_mode), "parentUid": parent.st_uid, "parentGid": parent.st_gid}


def config():
    data = json.loads(docker("compose", "config", "--format", "json"))
    project = os.environ["COMPOSE_PROJECT_NAME"]
    require(data["name"] == project)
    # The normal, unoverlaid configuration deliberately permits only the two
    # release image references to change. Check-only override is checked by shell.
    for name in ("app", "migrate"):
        data["services"][name].pop("image", None)
    volumes = data["volumes"]
    pg_volume = project + "_postgres_data"
    definition = volumes["postgres_data"]
    require(definition["name"] == pg_volume and not definition.get("external", False)
            and definition.get("driver", "local") == "local" and not definition.get("driver_opts"))
    require(not any(v.get("name") == pg_volume for k, v in volumes.items() if k != "postgres_data"))
    pg_mounts = data["services"]["postgres"]["volumes"]
    targets = [m for m in pg_mounts if m["target"] == "/var/lib/postgresql/data"]
    require(len(targets) == 1)
    mount = targets[0]
    require(mount["type"] == "volume" and mount["source"] == "postgres_data"
            and not mount.get("read_only") and not mount.get("volume", {}).get("subpath")
            and not (set(mount) - {"type", "source", "target", "read_only", "volume"}))
    require(not data["services"]["postgres"].get("volumes_from"))
    target = mount["target"]
    for other in pg_mounts:
        if other is not mount:
            require(other.get("source") != "postgres_data" and
                    not other["target"].startswith(target + "/") and
                    not target.startswith(other["target"].rstrip("/") + "/"))
    for service, definition in data["services"].items():
        if service != "postgres":
            require(not any(m.get("type") == "volume" and m.get("source") == "postgres_data"
                            for m in definition.get("volumes", [])))
    # All configured inputs, including optional SMTP/CA files, are fingerprinted.
    inputs = {}
    semantics = json.loads(json.dumps(data))
    for name, definition in data["secrets"].items():
        path = definition["file"]
        inputs["secret:" + name] = read_input(path)
        semantics["secrets"][name]["file"] = "secret:" + name
    for name in ("admin_password", "app_password", "writer_password", "migration_password", "invitation_key"):
        require("secret:" + name in inputs)
    for service, definition in data["services"].items():
        for index, mount in enumerate(definition.get("volumes", [])):
            if mount["type"] != "bind":
                continue
            source = Path(mount["source"])
            key = "bind:" + service + ":" + mount["target"]
            require(source.resolve(strict=True) == source)
            if service == "setup":
                # The inactive tools profile is never used by maintenance.
                semantics["services"][service]["volumes"][index]["source"] = key
                continue
            require(mount.get("read_only", False))
            if service == "app" and mount["target"] == "/run/secrets/bootstrap":
                require(source.is_dir())
                source = source / "first-admin.json"
            require(key not in inputs)
            inputs[key] = read_input(source)
            semantics["services"][service]["volumes"][index]["source"] = key
    require("bind:app:/run/secrets/bootstrap" in inputs)
    # Restore can relocate a project and the archived inputs, not change their
    # bytes, ownership, modes, origin or any other resolved service setting.
    semantics["name"] = "@project"
    for kind in ("volumes", "networks", "secrets", "configs"):
        for name, definition in semantics.get(kind, {}).items():
            if definition.get("name") == project + "_" + name:
                definition["name"] = "@project_" + name
    return data, {"project": project, "config": digest(data), "semantics": digest(semantics),
                  "inputs": inputs, "origin": data["services"]["app"]["environment"]["PUBLIC_ORIGIN"],
                  "volume": pg_volume}


def effective_binding(data, binding):
    # Validate the actual fully resolved maintenance overlay, not merely the
    # base Compose files. These are the only intentionally changed settings.
    env = dict(os.environ, COMPOSE_FILE=os.environ["COMMONFIELD_MAINTENANCE_COMPOSE_FILE"])
    actual = json.loads(docker("compose", "config", "--format", "json", env=env))
    expected = json.loads(json.dumps(data))
    for service in ("app", "migrate"):
        expected["services"][service].update(
            image=os.environ["COMMONFIELD_VERIFIED_IMAGE_ID"], pull_policy="never", restart="no")
    expected["services"]["migrate"]["command"] = ["node", "docker/migrate.mjs", "--check-installed"]
    require(actual == expected)
    return digest({"installation": binding, "effective": actual})


def inspect_container(container):
    data = json.loads(docker("container", "inspect", container))
    require(len(data) == 1 and data[0]["Id"] == container)
    return data[0]


def service_id(service, absent=False):
    output = docker("compose", "ps", "--all", "-q", service).decode().strip()
    if absent:
        require(not output)
        return None
    require(len(output) == 64 and all(c in "0123456789abcdef" for c in output))
    return output


def volume_details(name):
    data = json.loads(docker("volume", "inspect", name))
    require(len(data) == 1)
    value = data[0]
    require(value["Name"] == name and value["Driver"] == "local" and not value.get("Options")
            and os.path.isabs(value["Mountpoint"]) and os.path.normpath(value["Mountpoint"]) == value["Mountpoint"])
    return {key: value[key] for key in ("Name", "Driver", "Mountpoint", "CreatedAt", "Labels")}


def actual_mounts(data, service, container):
    value = inspect_container(container)
    labels = value["Config"]["Labels"]
    require(labels["com.docker.compose.project"] == data["name"]
            and labels["com.docker.compose.service"] == service)
    expected = {}
    for mount in data["services"][service].get("volumes", []):
        target = mount["target"]
        require(target not in expected)
        if mount["type"] == "bind":
            expected[target] = ("bind", mount["source"], not mount.get("read_only", False), None)
        elif mount["type"] == "volume":
            name = data["volumes"][mount["source"]]["name"]
            volume = volume_details(name)
            expected[target] = ("volume", volume["Mountpoint"], not mount.get("read_only", False), name)
        else:
            require(False)
    for entry in data["services"][service].get("secrets", []):
        name = entry["source"] if isinstance(entry, dict) else entry
        target = (entry.get("target") or name) if isinstance(entry, dict) else name
        if not target.startswith("/"):
            target = "/run/secrets/" + target
        require(target not in expected)
        expected[target] = ("bind", data["secrets"][name]["file"], False, None)
    actual = {}
    for mount in value["Mounts"]:
        target = mount["Destination"]
        require(target not in actual)
        actual[target] = (mount["Type"], mount["Source"], mount["RW"], mount.get("Name") or None)
    require(actual == expected)
    for key, expected_value in data["services"][service].get("environment", {}).items():
        matching = [env for env in value["Config"]["Env"] if env.startswith(key + "=")]
        require(isinstance(expected_value, str) and matching == [key + "=" + expected_value])
    return value


def current():
    data, binding = config()
    pg = service_id("postgres")
    value = actual_mounts(data, "postgres", pg)
    require(value["State"]["Status"] == "running")
    binding["postgres"] = pg
    binding["postgresImage"] = value["Image"]
    binding["volumeIdentity"] = volume_details(binding["volume"])
    labels = binding["volumeIdentity"]["Labels"]
    require(labels["com.docker.compose.project"] == binding["project"] and
            labels["com.docker.compose.volume"] == "postgres_data")
    return data, binding


def comparable_inputs(inputs):
    return {name: {key: value[key] for key in ("sha256", "uid", "gid", "mode", "parentMode", "parentUid", "parentGid")}
            for name, value in inputs.items()}


def backup_record():
    root = Path(os.environ["BACKUP"])
    member = root / "installation.before"
    manifest = (root / "SHA256SUMS")
    # During coordinated capture the manifest is not yet written. Every
    # maintenance consumer must otherwise match the covered member bytes.
    if manifest.exists():
        rows = [line.split() for line in manifest.read_text().splitlines()]
        covered = [parts[0] for parts in rows if len(parts) == 2 and parts[1] == member.name]
        require(covered == [read_input(member)["sha256"]])
    return json.loads(member.read_bytes())


def backup_binding():
    return backup_record()["installation"]


def original_app(data):
    app = service_id("app")
    value = actual_mounts(data, "app", app)
    require(value["State"]["Status"] in ("created", "exited"))
    return {"container": app, "image": value["Image"], "mounts": digest(sorted(value["Mounts"], key=lambda mount: mount["Destination"]))}


def write_binding(path, binding):
    with open(path, "x", encoding="utf-8") as stream:
        json.dump(binding, stream, sort_keys=True)
        stream.write("\n")


def check_current():
    data, binding = current()
    before = backup_binding()
    if binding["project"] == before["project"]:
        require(binding == before)
    else:
        restore = Path(os.environ["MAINTENANCE_RUN"] + ".restore-preflight") / "installation"
        require(restore.is_file() and not restore.is_symlink() and
                stat.S_IMODE(restore.stat().st_mode) == 0o600 and restore.stat().st_uid == os.getuid()
                and restore.stat().st_nlink == 1)
        receipt = {"binding": binding, "manifest": read_input(Path(os.environ["BACKUP"]) / "SHA256SUMS")["sha256"]}
        require(receipt == json.loads(restore.read_bytes()))
        ready = restore.parent / "ready"
        require(ready.is_file() and not ready.is_symlink() and
                stat.S_IMODE(ready.stat().st_mode) == 0o600 and ready.stat().st_uid == os.getuid()
                and ready.stat().st_nlink == 1 and json.loads(ready.read_bytes()) == receipt)
        compare_restore(before, binding)
    return data, binding


def compare_restore(before, binding):
    require(binding["project"] != before["project"] and binding["volume"] != before["volume"]
            and binding["semantics"] == before["semantics"]
            and binding["origin"] == before["origin"]
            and comparable_inputs(binding["inputs"]) == comparable_inputs(before["inputs"]))
    for name, value in binding["inputs"].items():
        if name.startswith("secret:") or name == "bind:app:/run/secrets/bootstrap":
            original = before["inputs"][name]
            require(value["path"] != original["path"] and
                    (value["device"], value["inode"]) != (original["device"], original["inode"]))
    if "postgresImage" in binding:
        require(binding["postgresImage"] == before["postgresImage"])


def require_independent_restore_services(data):
    # Compose may discover dependencies from more than depends_on. Restore
    # must create only the intended service, even if source and target both
    # resolve to the same dependent configuration.
    for service in ("postgres", "mailpit"):
        definition = data["services"][service]
        require(not any(definition.get(key) for key in
                        ("depends_on", "links", "external_links", "volumes_from", "extends")))
        for key in ("network_mode", "ipc", "pid", "uts", "cgroup"):
            value = definition.get(key)
            require(value is None or (isinstance(value, str) and
                                      not value.startswith(("service:", "container:"))))
            if service == "mailpit":
                require(value is None or (key != "network_mode" and value == "private"))
        if service == "mailpit":
            require(not definition.get("container_name"))


def restore_start():
    # Use the existing full archive, image and exclusive-attempt validation.
    # It is mandatory even if this internal helper is invoked directly.
    manifest_path = Path(os.environ["BACKUP"]) / "SHA256SUMS"
    with private_archive_member(manifest_path) as manifest:
        manifest_sha = hashlib.file_digest(manifest, "sha256").hexdigest()
    subprocess.run(["/bin/sh", "scripts/maintenance.sh", "validate-backup"],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    require(read_input(manifest_path)["sha256"] == manifest_sha)
    data, binding = config()
    compare_restore(backup_binding(), binding)
    require_independent_restore_services(data)
    require("commonfield.restore-token" not in data["services"]["postgres"].get("labels", {}))
    require(not docker("compose", "ps", "--all", "-q").strip())
    for service in ("app", "migrate", "postgres"):
        service_id(service, absent=True)
    names = []
    for logical, definition in data["volumes"].items():
        require(definition["name"] == binding["project"] + "_" + logical
                and not definition.get("external") and definition.get("driver", "local") == "local"
                and not definition.get("driver_opts"))
        names.append(definition["name"])
    require(len(set(names)) == len(names))
    name = binding["volume"]
    pg_image = docker("image", "inspect", "--format", "{{.Id}}", data["services"]["postgres"]["image"]).decode().strip()
    require(pg_image == backup_binding()["postgresImage"])
    # List success is required; inspect failure alone cannot prove absence.
    require(not set(names).intersection(docker("volume", "ls", "--format", "{{.Name}}").decode().splitlines()))
    require(read_input(manifest_path)["sha256"] == manifest_sha)
    token = secrets.token_hex(16)
    path = Path(os.environ["MAINTENANCE_RUN"] + ".restore-preflight")
    path.mkdir(mode=0o700)
    require(docker("volume", "create", "--driver", "local",
                   "--label", "com.docker.compose.project=" + binding["project"],
                   "--label", "com.docker.compose.volume=postgres_data",
                   "--label", "commonfield.restore-token=" + token, name).decode().strip() == name)
    volume = volume_details(name)
    require(volume["Mountpoint"] != backup_binding()["volumeIdentity"]["Mountpoint"])
    require(volume["Labels"].get("commonfield.restore-token") == token
            and volume["Labels"].get("com.docker.compose.project") == binding["project"]
            and volume["Labels"].get("com.docker.compose.volume") == "postgres_data")
    def attachments():
        return docker("ps", "--all", "--no-trunc", "--filter", "volume=" + name,
                      "--format", "{{.ID}}").decode().splitlines()
    service_id("postgres", absent=True)
    require(not attachments())
    # A new engine record alone does not prove the underlying directory empty.
    # Inspect through a single non-PG, networkless, read-only local container.
    docker("run", "--rm", "--pull", "never", "--network", "none", "--read-only",
           "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
           "--name", binding["project"] + "-restore-empty-" + token,
           "--label", "commonfield.restore-token=" + token,
           "--mount", "type=volume,source=" + name + ",target=/probe,readonly,volume-nocopy",
           "--entrypoint", "/bin/sh", pg_image, "-ec",
           'entries=$(ls -A -- /probe); test -z "$entries"')
    overlay = path / "restore-owner.json"
    write_binding(overlay, {"services": {"postgres": {"labels": {"commonfield.restore-token": token}}}})
    env = dict(os.environ, COMPOSE_FILE=os.environ["COMPOSE_FILE"] + ":" + str(overlay))
    # Validate the actual resolved create configuration. The ownership label
    # is the sole intentional change; config() also normalizes the two app
    # release image references, neither of which is created by this command.
    resolved = json.loads(docker("compose", "config", "--format", "json", env=env))
    for service in ("app", "migrate"):
        resolved["services"][service].pop("image", None)
    expected = json.loads(json.dumps(data))
    expected["services"]["postgres"].setdefault("labels", {})["commonfield.restore-token"] = token
    require(resolved == expected)
    require_independent_restore_services(resolved)
    require(not docker("compose", "ps", "--all", "-q").strip())
    require(not attachments() and volume_details(name) == volume)
    # Compose create does not support --no-deps. Its supported equivalent
    # here is up --no-start: no dependency creation, build, pull or recreate.
    docker("compose", "up", "--no-start", "--no-deps", "--no-build", "--pull", "never", "--no-recreate", "postgres", env=env)
    pg = service_id("postgres")
    def created():
        value = actual_mounts(data, "postgres", pg)
        require(value["State"]["Status"] == "created" and value["Image"] == pg_image
                and value["Config"]["Labels"].get("commonfield.restore-token") == token
                and attachments() == [pg])
    created()
    # Re-read resolved config, inputs and exact volume identity at the start cut.
    final_data, final_binding = config()
    require(final_binding == binding and volume_details(name) == volume)
    for service in ("app", "migrate"):
        service_id(service, absent=True)
    require(service_id("postgres") == pg)
    created()
    binding["postgres"] = pg
    binding["postgresImage"] = pg_image
    binding["volumeIdentity"] = volume
    require(read_input(manifest_path)["sha256"] == manifest_sha)
    receipt = {"binding": binding, "manifest": manifest_sha}
    write_binding(path / "installation", receipt)
    require(docker("start", pg).decode().strip() == pg)
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        value = inspect_container(pg)
        require(value["State"]["Status"] == "running")
        if value["State"].get("Health", {}).get("Status") == "healthy":
            require(service_id("postgres") == pg and volume_details(name) == volume and attachments() == [pg])
            write_binding(path / "ready", receipt)
            return
        require(value["State"].get("Health", {}).get("Status") == "starting")
        time.sleep(1)
    require(False)


def restore_target():
    data, binding = check_current()
    require(binding["project"] != backup_binding()["project"])
    require_independent_restore_services(data)
    for service in ("app", "migrate", "mailpit"):
        service_id(service, absent=True)
    require(inspect_container(binding["postgres"])["State"]["Status"] == "running")
    return binding


def private_archive_member(path):
    # Validate the opened file, not a stat followed by a separate reopen.
    require(path.resolve(strict=True) == path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    stream = os.fdopen(fd, "rb")
    try:
        value = os.fstat(fd)
        require(stat.S_ISREG(value.st_mode) and value.st_nlink == 1 and
                stat.S_IMODE(value.st_mode) == 0o600 and value.st_uid == os.getuid())
        require(path.stat() == value)
        return stream
    except BaseException:
        stream.close()
        raise


def load_manifest(root, receipt):
    with private_archive_member(root / "SHA256SUMS") as stream:
        raw = stream.read()
    require(hashlib.sha256(raw).hexdigest() == receipt["manifest"])
    rows = [line.split() for line in raw.decode("ascii").splitlines()]
    require(all(len(row) == 2 for row in rows))
    require(len({row[1] for row in rows}) == len(rows))
    return {name: sha for sha, name in rows}


def sealed_dump(path, expected_sha):
    # Linux file seals deny writes, growth and truncation even through another
    # writable descriptor. No named staging file or path is reopened by Docker.
    fd = os.memfd_create("commonfield-verified-restore", os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    stream = os.fdopen(fd, "r+b")
    try:
        os.fchmod(fd, 0o600)
        with private_archive_member(path) as source:
            while chunk := source.read(1024 * 1024):
                stream.write(chunk)
        stream.flush()
        seals = fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL
        fcntl.fcntl(fd, fcntl.F_ADD_SEALS, seals)
        require(fcntl.fcntl(fd, fcntl.F_GET_SEALS) == seals)
        stream.seek(0)
        require(hashlib.file_digest(stream, "sha256").hexdigest() == expected_sha)
        stream.seek(0)
        return stream
    except BaseException:
        stream.close()
        raise


def restore_load(*, after_load=None):
    root = Path(os.environ["BACKUP"])
    attempt = Path(os.environ["MAINTENANCE_RUN"] + ".restore-preflight")
    for directory in (root, attempt):
        require(directory.resolve(strict=True) == directory)
        value = directory.stat()
        require(stat.S_ISDIR(value.st_mode) and stat.S_IMODE(value.st_mode) == 0o700
                and value.st_uid == os.getuid())
    binding = restore_target()
    pg = binding["postgres"]
    with private_archive_member(attempt / "installation") as stream:
        receipt = json.load(stream)
    members = load_manifest(root, receipt)
    # Retain the actual destination database contract before loading any rows.
    with open("docker/database-contract.sql", "rb") as sql, open(attempt / "database", "xb") as output:
        subprocess.run(["docker", "exec", "-i", "-e",
                        "PGOPTIONS=-c default_transaction_read_only=on -c timezone=UTC -c datestyle=ISO -c search_path=pg_catalog",
                        pg, "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "commonfield", "-f", "-"],
                       stdin=sql, stdout=output, stderr=subprocess.DEVNULL, check=True)
    with private_archive_member(root / "database.before") as before:
        expected = before.read()
    require(expected and hashlib.sha256(expected).hexdigest() == members["database.before"]
            and (attempt / "database").read_bytes() == expected)
    with sealed_dump(root / "commonfield.dump", members["commonfield.dump"]) as dump:
        # This check follows the full dump copy/hash work and requires an empty
        # isolated database with no other database session at the load cut.
        empty = docker("exec", "-i", pg, "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "commonfield", "-c", """
          SELECT NOT EXISTS (
            SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
              AND c.relkind IN ('r','p','S','v','m')
          ) AND NOT EXISTS (
            SELECT FROM pg_stat_activity WHERE datname=current_database()
              AND pid<>pg_backend_pid()
          );""").strip()
        require(empty == b"t")
        require(restore_target() == binding and load_manifest(root, receipt) == members)
        subprocess.run(["docker", "exec", "-i", pg, "pg_restore", "-U", "postgres", "-d", "commonfield",
                        "--single-transaction", "--exit-on-error"], stdin=dump,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    # The stream was exact even if the source pathname changed during load;
    # refuse later phases if that retained archive is now inconsistent.
    require(read_input(root / "commonfield.dump")["sha256"] == members["commonfield.dump"])
    require(restore_target() == binding and load_manifest(root, receipt) == members)
    if after_load is not None:
        # Standalone variant may reconcile an exact known ACL representation
        # on this isolated target. Keep the original load and downstream check.
        after_load()
        require(read_input(root / "commonfield.dump")["sha256"] == members["commonfield.dump"])
        require(restore_target() == binding and load_manifest(root, receipt) == members)
    subprocess.run(["docker", "compose", "up", "-d", "--no-deps", "--no-build", "--pull", "never", "--wait", "mailpit"],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)


def main():
    os.umask(0o077)
    require(Path.cwd().resolve() == Path(__file__).resolve().parent.parent)
    action = sys.argv[1]
    if action == "capture":
        data, binding = current()
        app = original_app(data)
        for key in ("admin_password", "app_password", "writer_password", "migration_password", "invitation_key"):
            require(Path(binding["inputs"]["secret:" + key]["path"]).parent == Path(os.environ["STATE_DIR"]))
        require(Path(binding["inputs"]["bind:app:/run/secrets/bootstrap"]["path"]).parent == Path(os.environ["OPERATOR_DIR"]))
        write_binding(Path(os.environ["BACKUP"]) / "installation.before", {"installation": binding, "sourceApp": app})
    elif action == "verify-capture":
        data, binding = current()
        require({"installation": binding, "sourceApp": original_app(data)} == backup_record())
    elif action == "restore-start":
        restore_start()
    elif action == "restore-load":
        restore_load()
    elif action == "restore-target":
        print(restore_target()["postgres"])
    elif action in ("current", "mount"):
        data, binding = check_current()
        if action == "mount":
            require(effective_binding(data, binding) == sys.argv[4] and
                    read_input(Path(os.environ["BACKUP"]) / "SHA256SUMS")["sha256"] == sys.argv[5])
            require(service_id(sys.argv[2]) == sys.argv[3])
            actual_mounts(data, sys.argv[2], sys.argv[3])
        else:
            print(effective_binding(data, binding))
    else:
        require(False)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Neither raw subprocess output, config values nor exception text is safe.
        print("Maintenance refused: installation identity or retained input mismatch.", file=sys.stderr)
        sys.exit(1)
