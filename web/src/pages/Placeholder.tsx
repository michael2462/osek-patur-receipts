interface PlaceholderProps {
  title: string;
  step: number;
}

/** Shell-only page until its build step in IMPLEMENTATION_PLAN.md is reached. */
export function Placeholder({ title, step }: PlaceholderProps) {
  return (
    <div className="page">
      <header className="page-header">
        <h1>{title}</h1>
      </header>
      <div className="empty-state">העמוד הזה ייבנה בשלב {step} של תוכנית העבודה.</div>
    </div>
  );
}
