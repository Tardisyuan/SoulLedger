"use client";

import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/src/components/ui/Button";
import { cn } from "@/lib/utils";

/** Phone (<md): the children wait behind one button and open in place. From md up they are always shown and the button is not. */
export function PhoneFold({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="secondary" className="md:hidden" aria-expanded={open} onClick={() => setOpen(!open)}>
        {label}
        <ChevronDown aria-hidden="true" className={cn("ml-1 inline size-4", open && "rotate-180")} />
      </Button>
      <div className={cn("contents", !open && "max-md:hidden")}>{children}</div>
    </>
  );
}
