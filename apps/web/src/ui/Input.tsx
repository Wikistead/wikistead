import type { ComponentProps } from "react";
import { Input as ShadInput } from "../components/ui/input";
import { cn } from "../lib/utils";
import { useControlScale } from "./FormRow";

// App Input over the shadcn-style Input (border, focus ring, aria-invalid state), passing all native
// props through. `inputSize="sm"` for compact inline fields. Without `inputSize`, a FormRow's scale
// applies.
export function Input({ inputSize, className, ...props }: { inputSize?: "sm" | "md" } & ComponentProps<"input">) {
  const scale = useControlScale(inputSize, "md");
  return <ShadInput className={cn(scale === "sm" && "h-8 text-sm", className)} {...props} />;
}
