import type { KeyboardEvent, ReactNode } from "react";

// Paper card: warm surface with a hairline edge and soft lift on the paper bg.
export function Card({
  children,
  className = "",
  onClick,
  interactive = false,
  keyboardActionLabel,
  keyboardActionProvided = false,
}: {
  children: ReactNode;
  className?: string;
  onClick?: () => void;
  interactive?: boolean;
  keyboardActionLabel?: string;
  keyboardActionProvided?: boolean;
}) {
  const keyboardActionOwned = Boolean(keyboardActionLabel || keyboardActionProvided);
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!onClick || event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onClick();
  };

  return (
    <div
      onClick={onClick}
      onKeyDown={keyboardActionOwned ? undefined : handleKeyDown}
      role={onClick && !keyboardActionOwned ? "button" : undefined}
      tabIndex={onClick && !keyboardActionOwned ? 0 : undefined}
      className={`bg-surface text-on-surface rounded-card ring-1 ring-edge shadow-card p-4 ${
        interactive || onClick ? `cursor-pointer active:scale-[0.99] hover:shadow-lift transition-all ${keyboardActionOwned ? "has-[>button.sr-only:focus-visible]:outline-solid has-[>button.sr-only:focus-visible]:outline-2 has-[>button.sr-only:focus-visible]:outline-terracotta" : "focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-terracotta"}` : "transition-shadow"
      } ${className}`}
    >
      {keyboardActionLabel && onClick && (
        <button type="button" className="sr-only" aria-label={keyboardActionLabel} onClick={(event) => { event.stopPropagation(); onClick(); }} />
      )}
      {children}
    </div>
  );
}
