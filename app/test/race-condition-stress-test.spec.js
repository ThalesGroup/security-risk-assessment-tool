const { test, expect, _electron: electron } = require('@playwright/test');
const path = require('path');
const os = require('os');
const fs = require('fs');

const SWITCHES = Number(process.env.STRESS_SWITCHES || 300);
const HANG_TIMEOUT_MS = Number(process.env.STRESS_HANG_TIMEOUT_MS || 10000);
const SEED = Number(process.env.STRESS_SEED || 1);
const TABS = [
  'welcome',
  'project-context',
  'business-assets',
  'supporting-assets',
  'risks',
  'vulnerabilities',
  'isra-report',
];

const EDITORS = {
  'project-context': () => 'project-description__text',
  'business-assets': () => `business-assets__section-text-${document.getElementsByName('business-assets__section-checkboxes')[0].value}`,
  'supporting-assets': () => 'product-architecture-diagram__text',
  risks: () => 'risk__threatAgent__rich-text',
  vulnerabilities: () => 'vulnerability__details',
};

let electronApp;
let typed;
let page;
let userDataDir;
let errors;

const withDeadline = (promise, ms, label) => {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not answer within ${ms} ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
};

const createRandom = (seed) => {
  let state = seed;
  return (max) => {
    state = (state * 48271) % 2147483647;
    return state % max;
  };
};

const probeTab = ({ tab, rows }) => {
  const rowCount = (selector) => {
    const table = window.Tabulator && Tabulator.findTable(selector)[0];
    return table ? table.getData().length : 0;
  };
  const editorReady = (id) => !!(window.hugerte && hugerte.get(id)?.initialized);

  const checks = {
    newDocument: !window.__stale,
    activeTab: document.querySelector('.tab-button.active')?.dataset.id === tab,
    tabsUnlocked: [...document.querySelectorAll('.tab-button')].every((button) => !button.disabled),
  };

  if (tab === 'project-context') {
    checks.editor = editorReady('project-description__text');
  } else if (tab === 'business-assets') {
    const sections = [...document.getElementsByName('business-assets__section-checkboxes')];
    checks.sections = sections.length === rows;
    checks.editors = sections.every((box) => editorReady(`business-assets__section-text-${box.value}`));
  } else if (tab === 'supporting-assets') {
    checks.rows = rowCount('#supporting-assets__section-table') === rows;
    checks.editor = editorReady('product-architecture-diagram__text');
  } else if (tab === 'risks') {
    checks.rows = rowCount('#risks__table') === rows;
    checks.editor = editorReady('risk__threatAgent__rich-text');
  } else if (tab === 'vulnerabilities') {
    checks.rows = rowCount('#vulnerabilties__table') === rows;
    checks.editor = editorReady('vulnerability__details');
  }

  return checks;
};

const findBlocker = (editorId) => {
  const frame = document.getElementById(`${editorId}_ifr`);
  frame.scrollIntoView({ block: 'center' });
  const box = frame.getBoundingClientRect();
  const points = [[0.5, 0.5], [0.1, 0.1], [0.9, 0.1], [0.1, 0.9], [0.9, 0.9]];
  const blocker = points
    .map(([x, y]) => document.elementFromPoint(box.left + box.width * x, box.top + box.height * y))
    .find((hit) => hit !== frame);
  if (blocker === undefined) return null;
  return blocker ? `${blocker.tagName} id="${blocker.id}" class="${blocker.className}"` : 'off screen';
};

const describeFailure = async (context, checks) => {
  let mainProcess = 'responsive';
  try {
    await withDeadline(electronApp.evaluate(() => true), 3000, 'main process');
  } catch {
    mainProcess = 'BLOCKED';
  }
  const failed = checks
    ? Object.keys(checks).filter((key) => !checks[key]).join(', ')
    : 'renderer never answered';
  return [
    `HANG: ${context}`,
    `failed checks: ${failed}`,
    `main process: ${mainProcess}`,
    `errors: ${errors.join(' | ') || 'none'}`,
  ].join('\n');
};

const waitForTab = async (tab, context, rows = 2) => {
  const expiresAt = Date.now() + HANG_TIMEOUT_MS;
  let checks;

  while (Date.now() < expiresAt) {
    try {
      checks = await withDeadline(
        page.evaluate(probeTab, { tab, rows }),
        Math.max(expiresAt - Date.now(), 1),
        'renderer',
      );
      if (Object.values(checks).every(Boolean)) return;
    } catch {}
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }

  throw new Error(await describeFailure(context, checks));
};

const switchTo = async (tab, context, rows = 2) => {
  await page.evaluate(() => { window.__stale = true; });
  await page.locator(`.tab-button[data-id="${tab}"]`).click({ timeout: HANG_TIMEOUT_MS });
  await waitForTab(tab, context, rows);
};

const checkEditable = async (tab, context) => {
  if (!EDITORS[tab]) return;

  const editorId = await page.evaluate(EDITORS[tab]);
  const field = page.locator(`[id="${editorId}_ifr"]`).contentFrame().locator('body');
  const readValue = () => page.evaluate((id) => hugerte.get(id).getContent({ format: 'text' }).trim(), editorId);

  const expectValue = async (value, problem) => {
    try {
      await expect.poll(readValue, { timeout: HANG_TIMEOUT_MS }).toBe(value);
    } catch {
      throw new Error(`${problem}: ${context}\nexpected "${value}", found "${await readValue()}"`);
    }
  };

  if (typed[tab]) await expectValue(typed[tab], 'EDIT LOST');

  const value = `edit-${tab}-${Object.keys(typed).length}-${Date.now()}`;
  try {
    await expect.poll(() => page.evaluate(findBlocker, editorId), { timeout: HANG_TIMEOUT_MS }).toBeNull();
    await field.click({ timeout: HANG_TIMEOUT_MS });
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(value);
  } catch (error) {
    throw new Error(`CANNOT EDIT: ${context}\n${error.message}`);
  }
  await expectValue(value, 'CANNOT EDIT');
  typed[tab] = value;
};

const addEntry = async (tab, addSelector) => {
  await switchTo(tab, `setup: open ${tab}`, 1);
  await page.locator(addSelector).first().click();
  await waitForTab(tab, `setup: add to ${tab}`, 2);
};

test.describe('Tab switching stress', () => {
  test.beforeEach(async () => {
    errors = [];
    typed = {};
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isra-stress-'));
    electronApp = await electron.launch({
      args: [`--user-data-dir=${userDataDir}`, path.join(__dirname, '..')],
    });
    await electronApp.evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = () => 1;
    });
    page = await electronApp.firstWindow();
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('dialog', (dialog) => {
      errors.push(`alert: ${dialog.message()}`);
      dialog.dismiss().catch(() => {});
    });

    await page.waitForLoadState('load');

    await addEntry('business-assets', '#business-assets__section--add');
    await addEntry('supporting-assets', '#supporting-assets__section--add');
    await addEntry('risks', '#risks .add-delete-container button');
    await addEntry('vulnerabilities', '#vulnerabilities .add-delete-container button');
  });

  test.afterEach(async () => {
    const child = electronApp.process();
    const exited = new Promise((resolve) => { child.once('exit', resolve); });
    await withDeadline(electronApp.evaluate(({ app }) => app.exit(0)), 5000, 'exit').catch(() => {});
    await withDeadline(exited, 5000, 'exit').catch(() => child.kill('SIGKILL'));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {}
  });

  test(`survives ${SWITCHES} tab clicks with every tab still editable`, async () => {
    test.setTimeout(SWITCHES * 4000 + 60000);
    const random = createRandom(SEED);
    let current = 'welcome';

    for (let i = 1; i <= SWITCHES; i += 1) {
      const choices = TABS.filter((tab) => tab !== current);
      const next = choices[random(choices.length)];
      const context = `switch ${i}/${SWITCHES} ${current} -> ${next} (seed ${SEED})`;
      await switchTo(next, context);
      await checkEditable(next, context);
      current = next;
    }

    expect(errors).toEqual([]);
  });
});