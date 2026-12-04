import { cn } from "@/lib/utils";
import type { InputHTMLAttributes } from "react";

export function Input({ className, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn(
        "h-10 rounded-xl border border-white/10 bg-white/[0.03] px-3 text-[12px] text-text outline-none ring-accent/50 placeholder:text-muted focus:border-accent/35 focus:ring-1",
        className
      )}
      {...props}
    />
  );
}
