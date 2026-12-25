import { expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { LocalTime } from "./local-time";

test("labels the server-rendered time as UTC", () => {
  const html = renderToString(<LocalTime value="2026-01-02T01:00:00.000Z" />);
  expect(html).toContain('dateTime="2026-01-02T01:00:00.000Z"');
  expect(html).toContain("1/2/2026");
  expect(html).toContain("UTC</time>");
});
