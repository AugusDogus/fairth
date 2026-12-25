"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { PairCompanion } from "./pair-companion";

/** Opening this creates a pairing code, so ordinary visits to a finished setup page do not. */
export function PairAnotherPhone({ pairedPhones }: Readonly<{ pairedPhones: readonly string[] }>) {
  const [open, setOpen] = useState(false);
  if (open) return <div className="mt-5"><PairCompanion pairedPhones={pairedPhones} /></div>;
  return <Button className="mt-3" onClick={() => setOpen(true)} size="sm" type="button" variant="outline">Pair another phone</Button>;
}
