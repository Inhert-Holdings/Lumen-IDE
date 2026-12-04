import { cn } from "@/lib/utils";
import { forwardRef, type TextareaHTMLAttributes } from "react";

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea(
  { className, ...props },
  ref
) {
  return (
    <textarea
      ref={ref}
      className={cn(
        "rounded-2xl border border-white/10 bg-white/[0.03] px-3 py-2.5 text-[12px] text-text outline-none ring-accent/50 placeholder:text-muted focus:border-accent/35 focus:ring-1",
        className
      )}
      {...props}
    />
  );
});
