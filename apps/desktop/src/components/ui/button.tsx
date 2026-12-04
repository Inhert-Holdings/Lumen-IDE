import { cn } from "@/lib/utils";
import type { ButtonHTMLAttributes } from "react";

export function Button({ className, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      className={cn(
        "inline-flex h-8 items-center justify-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.04] px-3.5 text-[11px] font-semibold tracking-[0.01em] text-[#dce6f6] shadow-[0_8px_24px_rgba(0,0,0,0.16)] transition duration-150 hover:border-accent/35 hover:bg-accent/10 hover:text-white active:translate-y-px disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    />
  );
}
