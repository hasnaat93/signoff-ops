import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

// Settles the render-test convention: react-dom/server in the node environment, no jsdom (plan AC-22).
it("renders JSX with react-dom/server in vitest and escapes text", () => {
  const hostile = '<img src=x onerror="alert(1)">';
  const html = renderToStaticMarkup(<p>{hostile}</p>);
  expect(html).toBe("<p>&lt;img src=x onerror=&quot;alert(1)&quot;&gt;</p>");
});
