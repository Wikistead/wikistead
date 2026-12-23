import { createContext, useContext, type HTMLAttributes } from "react";
import { cn } from "../lib/utils";

// A form row sets one size scale for the controls inside it, so a hand-built row cannot mix a 36px
// Input with 32px Selects and Buttons. An explicit `size` on a control still wins, and outside a row
// the context is null and controls keep their own defaults.
export type ControlScale = "sm" | "md";

const FormScaleContext = createContext<ControlScale | null>(null);

/** The scale a control should render at: its own prop, else its row's, else the control's own default. */
export function useControlScale(explicit: ControlScale | null | undefined, fallback: ControlScale): ControlScale {
  const row = useContext(FormScaleContext);
  return explicit ?? row ?? fallback;
}

/**
 * One line of a form, compact (`sm`, 32px) by default. Children sit in a wrapping flex row aligned to
 * their bottoms, so a field with a label above it still lines up with the plain controls beside it.
 */
export function FormRow({
  scale = "sm",
  className,
  children,
  ...rest
}: { scale?: ControlScale } & HTMLAttributes<HTMLDivElement>) {
  return (
    <FormScaleContext.Provider value={scale}>
      <div data-form-row="" className={cn("flex flex-wrap items-end gap-2", className)} {...rest}>
        {children}
      </div>
    </FormScaleContext.Provider>
  );
}
