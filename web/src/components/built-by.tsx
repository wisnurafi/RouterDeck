import { Logo } from "./brand";

export function BuiltByFooter() {
  return (
    <footer className="border-t border-subtle">
      <div className="mx-auto grid max-w-6xl gap-8 px-4 py-10 text-[13px] sm:grid-cols-[1fr_auto] sm:px-6">
        <div>
          <Logo />
          <p className="mt-3 max-w-[60ch] text-muted">
            An independent, open-source project. Not affiliated with SLT-Mobitel, Dialog, Hutch, Airtel, Starlink or any router maker. Provider names and logos belong to their owners.
          </p>
        </div>
        <div className="flex flex-col gap-2 sm:items-end">
          <p>
            <span className="text-muted">Designed &amp; built by</span>{" "}
            <a href="https://pramitha.lk" target="_blank" rel="noopener" className="font-semibold underline decoration-[var(--border)] underline-offset-4 hover:decoration-[var(--text)]">Pramitha Jayasooriya</a>
            <span className="text-muted"> · ZTE ZXHN fork by</span>{" "}
            <a href="https://github.com/wisnurafi" target="_blank" rel="noopener" className="font-semibold underline decoration-[var(--border)] underline-offset-4 hover:decoration-[var(--text)]">Wisnu Rafi Hidayaturrahman</a>
          </p>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted">
            <a href="https://pramitha.lk" target="_blank" rel="noopener" className="hover:text-[var(--text)]">
              pramitha.lk
            </a>
            <a href="https://github.com/wisnurafi/RouterDeck" target="_blank" rel="noopener" className="hover:text-[var(--text)]">
              GitHub
            </a>
            <a href="/privacy/" className="hover:text-[var(--text)]">
              Privacy
            </a>
            <a href="https://github.com/wisnurafi/RouterDeck/blob/main/SECURITY.md" target="_blank" rel="noopener" className="hover:text-[var(--text)]">
              Security
            </a>
            <a href="https://github.com/wisnurafi/RouterDeck/blob/main/LICENSE" target="_blank" rel="noopener" className="hover:text-[var(--text)]">
              MIT License
            </a>
          </div>
        </div>
      </div>
    </footer>
  );
}
