import { test, expect } from "@playwright/test";

// Après une mise en ligne, une page gardée en cache demande un fichier supprimé.
test.use({ serviceWorkers: "block" });

test("fichier manquant : recharge une seule fois, puis propose Réessayer", async ({ page }) => {
  let pages = 0;
  page.on("request", (r) => r.isNavigationRequest() && pages++);
  await page.route("**/assets/index-*.js", (r) => r.fulfill({ status: 404, body: "" }));
  await page.goto("./");
  await expect(page.locator("#boot-retry")).toBeVisible();
  expect(pages).toBe(2);
});

test("page ancienne : le rechargement automatique ramène la connexion", async ({ page }) => {
  let first = true;
  await page.route("**/assets/index-*.js", (r) => {
    if (!first) return r.continue();
    first = false;
    return r.fulfill({ status: 404, body: "" });
  });
  await page.goto("./?x=1");
  await expect(page.locator("#login-form")).toBeVisible();
  expect(new URL(page.url()).searchParams.get("x")).toBe("1");
});

test("démarrage bloqué : Réessayer apparaît sans effacer la session", async ({ page }) => {
  await page.route("**/boot-guard.js", async (r) => {
    const x = await r.fetch();
    await r.fulfill({ response: x, body: (await x.text()).replace("STUCK_MS = 12000", "STUCK_MS = 500") });
  });
  await page.route("**/assets/index-*.js", (r) => r.fulfill({ contentType: "text/javascript", body: "" }));
  await page.addInitScript(() => localStorage.setItem("temoin", "1"));
  await page.goto("./");
  await expect(page.locator("#boot-retry")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("temoin"))).toBe("1");
});

test("démarrage normal : pas de bouton Réessayer", async ({ page }) => {
  await page.goto("./");
  await expect(page.locator("#login-form")).toBeVisible();
  await expect(page.locator("#boot-retry")).toHaveCount(0);
});

test.describe("avec le service worker", () => {
  test.use({ serviceWorkers: "allow" });
  test("la page s'ouvre toujours par le service worker", async ({ page }) => {
    await page.goto("./");
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    for (const url of ["./", "./?sign=abc", "./amivet-pulse.html?source=pwa"]) {
      await page.goto(url);
      await expect(page.locator("#login-form")).toBeVisible();
    }
    const keys = await page.evaluate(async () => {
      const out: string[] = [];
      for (const n of await caches.keys()) for (const r of await (await caches.open(n)).keys()) out.push(r.url);
      return out;
    });
    expect(keys.some((k) => k.includes("sign="))).toBe(false);
  });
});
