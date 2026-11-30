export function Toggle({ on, onChange, title, disabled }: { on: boolean; onChange(on: boolean): void; title?: string; disabled?: boolean }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      title={title}
      disabled={disabled}
      className={`switch ${on ? "on" : ""}`}
      onClick={() => onChange(!on)}
    >
      <span />
    </button>
  )
}
