import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { URL } from "node:url";
import woff2 from "wawoff2";

const pins = {
  "cyrillic-ext": ["ef572f9187a8be018d9d9c2c6b77c1f6cb2af4199f02fc16c292ea10ab25a2cc", "fb13a67e56ca9824f41a3b0bbd4d25f679af405b40a098fbfdd2bdfd972ff2e3"],
  cyrillic: ["f0bb586459ce8f09b238285040f17e3e9e9538b2c5a7aae0775194e33c36c3c3", "05daede76071f389c43dc22475d90442175d8bebce79c46f4f7e00f9310323e1"],
  "greek-ext": ["eadedd9e13c2582430a9fb1519eb86152fdabb483a6f66d90f8d8a52e977a1b7", "9bec4c4452ae533345111137d4f27751fc652415795781b55ab85bec4eb7cc0d"],
  greek: ["c15ddd00a9927b56f5c655a41f976f79bd848a20cce91fc14227751872a1cc27", "2e9177f6224ef881374ebc2fbf86101f475373b807bd190291a76c650c07e44f"],
  vietnamese: ["547ad9fdaeb0ae43487f4b8a02e47c36553c0c0cb73c8aa98f93b7b615f6b55d", "b564fd96eb801c5c9c3bbffcb584c48c6f84de33deadb2fc7f7c9ec1a6a41a5b"],
  "latin-ext": ["6744a7f509ebc6ab220a6cd4ea77e898adf014f03d88dcda5d45d8a9feefb4e9", "8b29e950f60ba1b68c8360a8e5e39db6e4ae9189c3459f3a158e9c8f91afe6d0"],
  latin: ["8909904ab6c872eb994093482a88a28eca2cd95912d7b6fecd72103b0dc07edc", "7c7c718a62e315a83fb5b5b0b086028bae10fc153701cf0f0b168e5f5a0c28f9"],
};
const origin = new URL("../node_modules/@fontsource/inter/", import.meta.url);
const target = new URL("../dist/web/text-layout/", import.meta.url);
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const assets = [];
for (const [subset, [compressedHash, decodedHash]] of Object.entries(pins)) {
  const compressed = await readFile(new URL(`files/inter-${subset}-400-normal.woff2`, origin));
  if (sha256(compressed) !== compressedHash) throw new Error("Inter source fingerprint differs");
  const decoded = await woff2.decompress(compressed);
  if (sha256(decoded) !== decodedHash) throw new Error("Inter decoded fingerprint differs");
  // The decoder reuses its WASM output buffer on the next call.
  assets.push([subset, Uint8Array.from(decoded)]);
}
await mkdir(target, { recursive: true });
for (const [subset, decoded] of assets)
  await writeFile(new URL(`${subset}.ttf`, target), decoded);
await copyFile(new URL("LICENSE", origin), new URL("LICENSE", target));
await copyFile(new URL("../src/web/lucide-LICENSE.txt", import.meta.url), new URL("../dist/web/lucide-LICENSE.txt", import.meta.url));

const licenses = new URL("../dist/web/licenses/", import.meta.url);
await mkdir(licenses, { recursive: true });
await copyFile(new URL("../LICENSE", import.meta.url), new URL("commonfield-AGPL.txt", licenses));
const require = createRequire(import.meta.url);
const browserLicenses = ["react", "react-dom", "zod", "unicode-segmenter", "@cto.af/linebreak"].map(name =>
  [name, new URL(`../node_modules/${name}/LICENSE`, import.meta.url)]);
const reactDomRequire = createRequire(require.resolve("react-dom"));
browserLicenses.push(["scheduler", reactDomRequire.resolve("scheduler/package.json").replace(/package\.json$/, "LICENSE")]);
// unicode-trie-runtime 3.2.9 omits the license from npm. Retain the exact text
// from the package's npm gitHead e82d02e5c6f6e5d6e6d66bd75ac0bb2cb397abef.
browserLicenses.push(["@cto.af/unicode-trie-runtime", new URL("./licenses/unicode-trie-LICENSE.txt", import.meta.url)]);
const browserNotices = await Promise.all(browserLicenses.map(async ([name, file]) => `${name}\n${await readFile(file, "utf8")}`));
await writeFile(new URL("browser-dependencies.txt", licenses), browserNotices.join("\n\n"));
