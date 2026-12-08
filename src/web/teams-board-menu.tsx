import React, { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

function narrowScreen() {
  return innerWidth <= 599 || (innerWidth <= 900 && innerHeight <= 500);
}

type MenuNavigation = {
  key: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean;
};

function verticalMenuTarget(key: string, all: HTMLElement[], row: HTMLElement[], index: number) {
  const step = key === "ArrowDown" ? 1 : -1;
  const rowEdge = step === 1 ? row.length - 1 : 0;
  const edge = row.length ? all.indexOf(row[rowEdge]!) : index;
  return all[(edge + step + all.length) % all.length];
}

function menuNavigationTarget(event: MenuNavigation, all: HTMLElement[], row: HTMLElement[], index: number,
  rowIndex: number, { section, sections, sheet }: { section: boolean; sections: boolean; sheet: boolean }) {
  if (row.length && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
    return row[(rowIndex + (event.key === "ArrowLeft" ? -1 : 1) + row.length) % row.length];
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") return verticalMenuTarget(event.key, all, row, index);
  if (event.key === "Home") return all[0];
  if (event.key === "End") return all.at(-1);
  if (sections && !section && /^[a-z]$/i.test(event.key) && !event.ctrlKey && !event.altKey && !event.metaKey)
    return all.find((button) => button.textContent?.trim().toLowerCase().startsWith(event.key.toLowerCase()));
  if (sheet && event.key === "Tab" && (event.shiftKey ? index === 0 : index === all.length - 1))
    return event.shiftKey ? all.at(-1) : all[0];
  return undefined;
}

export function BoardActionMenu({ anchor, label, subtitle, positionKey, onClose, children, sections,
  compact }: {
  anchor: SVGElement | HTMLElement;
  label: string;
  positionKey: string;
  onClose: (restore: boolean) => void;
  children: React.ReactNode;
} & Partial<{
  subtitle: string | undefined;
  sections: readonly { name: string; value?: string; content: React.ReactNode; before?: React.ReactNode }[] | undefined;
  compact: boolean | undefined;
}>) {
  const menu = useRef<HTMLElement | null>(null);
  const submenu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const [narrow, setNarrow] = useState(narrowScreen);
  const sheet = narrow && !compact;
  const MenuSurface = sheet ? "dialog" : "div";
  const [position, setPosition] = useState({ left: 8, top: 8 });
  const [submenuPosition, setSubmenuPosition] = useState({ left: 8, top: 8 });
  const [activeSection, setActiveSection] = useState<string>();
  const section = sections?.find(({ name }) => name === activeSection);
  const [portal, setPortal] = useState<HTMLDivElement | null>(null);
  const sheetDrag = useRef<{ pointer: number; y: number } | undefined>(undefined);
  const focusBack = useRef(false);
  const restoreBackground = useRef<(() => void) | undefined>(undefined);
  const dismiss = (restore: boolean) => {
    restoreBackground.current?.();
    close.current(restore);
  };
  useLayoutEffect(() => {
    if (!sheet || !portal?.parentElement) return;
    const background = [...portal.parentElement.children].filter((node): node is HTMLElement =>
      node instanceof HTMLElement && node !== portal && !node.inert);
    for (const node of background) node.inert = true;
    const resume = () => { for (const node of background) node.inert = false; };
    restoreBackground.current = resume;
    return () => { resume(); restoreBackground.current = undefined; };
  }, [portal, sheet]);
  useLayoutEffect(() => {
    const place = () => {
      setNarrow(narrowScreen());
      const source = anchor.getBoundingClientRect();
      const { width, height } = menu.current!.getBoundingClientRect();
      const view = window.visualViewport;
      const left = view?.offsetLeft ?? 0;
      const top = view?.offsetTop ?? 0;
      const right = left + (view?.width ?? innerWidth);
      const bottom = top + (view?.height ?? innerHeight);
      const below = source.bottom + 8;
      const above = source.top - height - 8;
      const rootPosition = {
        left: Math.max(left + 8, Math.min(source.right - width, right - width - 8)),
        top: Math.max(top + 8, Math.min(below + height > bottom - 8 ? above : below, bottom - height - 8)),
      };
      setPosition(rootPosition);
      const panel = submenu.current?.getBoundingClientRect();
      if (panel) {
        const offset = trigger.current?.offsetTop ?? 0;
        const after = rootPosition.left + width + 4;
        setSubmenuPosition({
          left: Math.max(left + 8, Math.min(after + panel.width <= right - 8 ? after : rootPosition.left - panel.width - 4,
            right - panel.width - 8)),
          top: Math.max(top + 8, Math.min(rootPosition.top + offset, bottom - panel.height - 8)),
        });
      }
    };
    place();
    window.addEventListener("resize", place);
    window.visualViewport?.addEventListener("resize", place);
    window.visualViewport?.addEventListener("scroll", place);
    return () => {
      window.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
    };
  }, [anchor, positionKey, section?.name, sheet]);
  useLayoutEffect(() => {
    if (!section && focusBack.current) {
      focusBack.current = false;
      [...(menu.current?.querySelectorAll<HTMLButtonElement>("[data-section]") ?? [])]
        .find((button) => button.dataset.section === trigger.current?.dataset.section)?.focus();
    } else {
      const panel = (sheet || !section ? menu : submenu).current;
      const checked = section && panel?.querySelector<HTMLButtonElement>("button[role='menuitemradio'][aria-checked='true']");
      (checked || panel?.querySelector<HTMLButtonElement>("button[role]:not(:disabled)"))?.focus();
    }
  }, [anchor, section?.name, sheet]);
  useLayoutEffect(() => {
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !submenu.current?.contains(target) && !anchor.contains(target) &&
        !(target instanceof Element && target.closest(".teams-menu-scrim"))) dismiss(false);
    };
    const escapeAfterFocusLoss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented ||
          (event.target !== document.body && event.target !== anchor)) return;
      event.preventDefault();
      if (section) { focusBack.current = true; setActiveSection(undefined); }
      else dismiss(true);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escapeAfterFocusLoss);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escapeAfterFocusLoss);
    };
  }, [anchor, section]);
  const goBack = () => { focusBack.current = true; setActiveSection(undefined); };
  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape" || (!sheet && event.key === "Tab")) {
          if (event.key === "Escape") event.preventDefault();
          if (event.key === "Escape" && section) goBack();
          else dismiss(event.key === "Escape");
          return;
        }
        const all = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)")];
        const index = all.indexOf(document.activeElement as HTMLElement);
        const group = (event.target as HTMLElement).closest("[data-choice-row]");
        const row = group ? all.filter((item) => group.contains(item)) : [];
        const rowIndex = row.indexOf(document.activeElement as HTMLElement);
        if (!row.length && section && event.key === "ArrowLeft") {
          event.preventDefault();
          goBack();
          return;
        }
        const next = menuNavigationTarget(event, all, row, index, rowIndex, { section: Boolean(section), sections: Boolean(sections), sheet });
        if (next) { event.preventDefault(); next.focus(); }
  };
  const rootItems = <>
    {sections?.map(({ name, value, before }) =>
      <React.Fragment key={name}>{before}{sectionButton(name, value)}</React.Fragment>)}
    {children}
  </>;
  function sectionButton(name: string, value?: string) {
    const open = (button: HTMLButtonElement) => {
      trigger.current = button;
      setActiveSection(name);
    };
    return <button key={name} role="menuitem" type="button" aria-label={name} aria-haspopup="menu"
      data-section={name} aria-expanded={section?.name === name} onClick={(event) => open(event.currentTarget)}
      onKeyDown={(event) => {
        if (event.key !== "ArrowRight" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        open(event.currentTarget);
      }}>
      {name}<small aria-hidden="true">{value} ›</small>
    </button>;
  }
  return createPortal(<div ref={setPortal} className="teams-menu-portal">
    {sheet && <div className="teams-menu-scrim" aria-hidden="true" onClick={() => dismiss(true)} />}
    <MenuSurface ref={(node: HTMLDivElement | HTMLDialogElement | null) => { menu.current = node; }} open={sheet || undefined}
      role={sheet ? undefined : "menu"} tabIndex={-1} aria-modal={sheet || undefined} aria-label={label}
      aria-description={sections ? subtitle : undefined}
      aria-hidden={!sheet && Boolean(section) || undefined} inert={!sheet && Boolean(section)}
      data-sheet={sheet || undefined} data-line-options={sections ? true : undefined}
      data-compact={compact || Boolean(sections) || undefined}
      data-more={compact || undefined}
      className="teams-object-menu" style={sheet ? undefined : position} onKeyDown={onKeyDown}>
      {sheet && sections && <button type="button" className="teams-line-sheet-grip" aria-label="Close"
        onClick={() => dismiss(true)} onPointerDown={(event) => {
          if (sheetDrag.current || event.button !== 0) return;
          sheetDrag.current = { pointer: event.pointerId, y: event.clientY };
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }} onPointerUp={(event) => {
          const drag = sheetDrag.current;
          if (drag?.pointer !== event.pointerId) return;
          sheetDrag.current = undefined;
          if (event.clientY - drag.y >= 44) dismiss(true);
        }} onLostPointerCapture={(event) => {
          if (sheetDrag.current?.pointer === event.pointerId) sheetDrag.current = undefined;
        }} onPointerCancel={(event) => {
          if (sheetDrag.current?.pointer === event.pointerId) sheetDrag.current = undefined;
        }}><span aria-hidden="true" /></button>}
      {(sheet && !sections || label === "Selection actions") && <div className="teams-menu-header">
        {sheet && <strong>{label}</strong>}
        {subtitle && <span>{subtitle}</span>}
      </div>}
      {sheet ? <div role="menu" tabIndex={-1} aria-label={section?.name ?? label} className="teams-sheet-menu">
        {section ? <><div className="teams-line-sheet-heading">
          <button role="menuitem" type="button" aria-label="Back" onClick={goBack}>‹</button>
          <strong>{section.name}</strong>
        </div>{section.content}</> : rootItems}
      </div> : rootItems}
      {sheet && !sections && <button type="button" className="teams-menu-close" onClick={() => dismiss(true)}>Close</button>}
    </MenuSurface>
    {!sheet && section && <div ref={submenu} className="teams-object-menu teams-line-submenu" data-compact
      data-section-name={section.name} role="menu" tabIndex={-1} aria-label={section.name} style={submenuPosition}
      onKeyDown={onKeyDown}>{section.content}</div>}
  </div>, document.querySelector("main") ?? document.body);
}

export function LineChoice<T extends string | number>({ title, values, value, name, sample, onChange, disabled, list }: {
  title: string;
  values: readonly T[];
  value: T;
  name: (value: T) => string;
  sample: (value: T) => React.ReactNode;
  onChange: (value: T) => void;
} & Partial<{ disabled: boolean | undefined; list: boolean | undefined }>) {
  return <fieldset aria-label={title} data-choice-row={!list || undefined}
    className={list ? "teams-line-choice-list" : "teams-line-choice-row"}>
    {!list && <span aria-hidden="true">{title}</span>}
    {values.map((choice) => <button type="button" role="menuitemradio" aria-label={name(choice)} key={choice}
      className="teams-line-choice" aria-checked={value === choice} aria-disabled={disabled || undefined}
      onClick={() => { if (!disabled && choice !== value) onChange(choice); }}>
      {sample(choice)}{value === choice && <i aria-hidden="true">✓</i>}
    </button>)}
  </fieldset>;
}
