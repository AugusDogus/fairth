"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => undefined;

/** A time in the viewer's zone. The server cannot know that zone, so its HTML is labelled UTC until hydration. */
export function LocalTime({ value }: Readonly<{ value: string }>) {
  const date = new Date(value);
  const text = useSyncExternalStore(
    subscribe,
    () => date.toLocaleString(),
    () => date.toLocaleString("en-US", { timeZone: "UTC", timeZoneName: "short" }),
  );
  return <time dateTime={date.toISOString()}>{text}</time>;
}
