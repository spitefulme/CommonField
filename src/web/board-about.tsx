import { useId, type Ref } from "react";
import "./board-about.css";

export function BoardAbout({ ref, onClose }: { ref: Ref<HTMLDialogElement>; onClose: () => void }) {
  const title = useId();
  return <dialog ref={ref} className="board-about" aria-labelledby={title} onClose={onClose}>
    <h2 id={title}>About CommonField</h2>
    <p>A self-hosted team whiteboard. Copyright © 2026 Guillermo Moreno.</p>
    <p>Licensed under the GNU Affero General Public License, version 3 or later.</p>
    <ul>
      <li><a href="https://github.com/spitefulme/CommonField" target="_blank" rel="noopener noreferrer">Source code</a></li>
      <li><a href="/licenses/commonfield-AGPL.txt" target="_blank" rel="noopener">AGPL license</a></li>
      <li><a href="/licenses/harfbuzz-notices.txt" target="_blank" rel="noopener">HarfBuzz and harfbuzzjs notices</a></li>
      <li><a href="/text-layout/LICENSE" target="_blank" rel="noopener">Inter font license</a></li>
      <li><a href="/lucide-LICENSE.txt" target="_blank" rel="noopener">Lucide icon license</a></li>
      <li><a href="/licenses/browser-dependencies.txt" target="_blank" rel="noopener">Other browser dependency notices</a></li>
    </ul>
    <form method="dialog"><button type="submit">Close</button></form>
  </dialog>;
}
