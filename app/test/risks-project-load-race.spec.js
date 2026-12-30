const { test, expect, _electron: electron } = require('@playwright/test');
const path = require('path');
const os = require('os');
const fs = require('fs');

const APP_DIR = path.join(__dirname, '..');
const PROJECT_FILE = path.join(APP_DIR, '..', 'doc', 'resources', 'sample_overflow.sra');
const RENDER_MODULE = path.join(APP_DIR, '..', 'lib', 'src', 'api', 'Risk', 'render-risks.js');
const RISK_TABLE = '#risks__table';

async function holdRisksRenderReply(electronApp, page) {
  await page.addInitScript(() => {
    if (window !== window.top || !location.pathname.endsWith('/risks.html')) return;

    // Observe delivery independently of the Risks renderer's late subscription.
    document.addEventListener('DOMContentLoaded', () => {
      window.project.load((data) => {
        window.receivedProjectRiskCount = JSON.parse(data).Risk.length;
      });
    }, { once: true });
  });

  await electronApp.evaluate(({ ipcMain }, modulePath) => {
    const require = process.getBuiltinModule('module').createRequire(modulePath);
    const { renderRisks } = require(modulePath);
    const gate = new Promise((resolve) => {
      globalThis.releaseRisksRenderReply = resolve;
    });

    ipcMain.removeHandler('render:risks');
    ipcMain.handle('render:risks', async () => {
      const result = renderRisks();
      await gate;
      return result;
    });
  }, RENDER_MODULE);
}

async function openTab(page, id) {
  await page.locator(`.tab-button[data-id="${id}"]`).click();
  await page.waitForURL(`**/${id}.html`);
}

for (const holdReply of [false, true]) {
  const timing = holdReply ? 'project arrives before the render reply' : 'normal timing';

  test(`Risks table loads a saved project: ${timing}`, async ({}, testInfo) => {
    const project = JSON.parse(fs.readFileSync(PROJECT_FILE, 'utf8'));
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isra-risks-load-'));
    const errors = [];
    let electronApp;
    let child;
    let page;

    try {
      electronApp = await electron.launch({ args: [`--user-data-dir=${userDataDir}`, APP_DIR] });
      child = electronApp.process();
      page = await electronApp.firstWindow();
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('dialog', (dialog) => {
        errors.push(`alert: ${dialog.message()}`);
        dialog.dismiss().catch(() => {});
      });

      const projectName = page.locator('#welcome__isra-meta--project-name');
      await expect(projectName).toBeVisible();
      await expect(page.locator('.tab-button[data-id="welcome"]')).toBeEnabled();
      await electronApp.evaluate(({ dialog, Menu }, filePath) => {
        dialog.showMessageBoxSync = () => 1;
        dialog.showOpenDialogSync = () => [filePath];
        const fileMenu = Menu.getApplicationMenu().items.find((item) => item.label === 'File');
        fileMenu.submenu.items.find((item) => item.label === 'Open File').click();
      }, PROJECT_FILE);
      await expect(projectName).toHaveValue(project.ISRAmeta.projectName);

      await openTab(page, 'business-assets');
      await openTab(page, 'supporting-assets');
      if (holdReply) await holdRisksRenderReply(electronApp, page);
      await openTab(page, 'risks');

      if (holdReply) {
        await page.waitForFunction(
          (count) => window.receivedProjectRiskCount === count,
          project.Risk.length,
          { timeout: 5000 },
        );
        await electronApp.evaluate(() => globalThis.releaseRisksRenderReply());
      }

      await expect(page.locator(`${RISK_TABLE} .tabulator-row`).first()).toBeVisible();
      await expect.poll(() => page.evaluate((selector) => {
        return window.Tabulator?.findTable(selector)[0]?.getData().length;
      }, RISK_TABLE)).toBe(project.Risk.length);
    } catch (error) {
      const state = await page?.evaluate((selector) => {
        const table = window.Tabulator?.findTable(selector)[0];
        return {
          url: location.href,
          receivedProjectRiskCount: window.receivedProjectRiskCount ?? null,
          tableMounted: Boolean(table),
          modelRows: table?.getData().length ?? null,
          domRows: document.querySelectorAll(`${selector} .tabulator-row`).length,
          editorInitialized: Boolean(window.hugerte?.get('risk__threatAgent__rich-text')?.initialized),
          tabsDisabled: document.querySelectorAll('.tab-button:disabled').length,
        };
      }, RISK_TABLE).catch(() => null);
      await testInfo.attach('Risks tab state', {
        body: JSON.stringify({ state, errors }, null, 2),
        contentType: 'application/json',
      });
      throw error;
    } finally {
      try {
        if (electronApp) {
          const closed = electronApp.waitForEvent('close', { timeout: 5000 });
          const exit = electronApp.evaluate(({ app }) => {
            globalThis.releaseRisksRenderReply?.();
            setImmediate(() => app.exit(0));
          }).catch(() => {});
          await Promise.all([closed, exit]);
        }
      } finally {
        if (child?.exitCode === null && child.signalCode === null) child.kill();
        fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    }
  });
}
