/**
 * Long-term goals of a budget category (read only).
 *
 * Actual keeps the goal definitions in the category itself: `categories.goal_def`
 * holds the templates as JSON, whether they came from notes (`#goal 1500`) or
 * from the goal editor in the interface. A long-term goal is the template of
 * type "goal": its amount is compared with the category balance, not with what
 * was budgeted in the month. When templates are applied, Actual also writes the
 * month's target in the budget table (`zero_budgets` or, in tracking budgets,
 * `reflect_budgets`) with `long_goal = 1`; that row is the fallback when the
 * definition cannot be read.
 *
 * Neither field is returned by getBudgetMonth, so both are read with AQL.
 * They are internal columns, so anything in an unexpected shape is treated as
 * "no goal" instead of guessed at.
 */
import { resolveCategory } from './validation.js';

/** Goal template amount (budget currency units, as typed: 1500 or "1500.50") → cents, or null. */
export function goalAmountCents(value) {
  const amount = typeof value === 'string' ? Number(value.replace(',', '.')) : value;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return null;
  return Math.round(amount * 100);
}

/** The long-term goal of a `goal_def` value (JSON text or array), in cents, or null. */
export function longTermGoalFromDefinition(goalDef) {
  let templates = goalDef;
  if (typeof goalDef === 'string') {
    try {
      templates = JSON.parse(goalDef);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(templates)) return null;
  const goal = templates.find((template) => template && typeof template === 'object' && template.type === 'goal');
  return goal ? goalAmountCents(goal.amount) : null;
}

/** "2026-12" → 202612, the month format of the budget tables. */
export function budgetTableMonth(month) {
  return Number(month.replace('-', ''));
}

async function categoryDefinition(api, categoryId) {
  const { data } = await api.aqlQuery(api.q('categories').filter({ id: categoryId }).select(['id', 'goal_def']));
  return data?.[0] ?? null;
}

/** The month's row of the budget table in use (envelope or tracking), or null. */
async function budgetRow(api, categoryId, month) {
  for (const table of ['zero_budgets', 'reflect_budgets']) {
    try {
      const { data } = await api.aqlQuery(api.q(table).filter({ category: categoryId, month: budgetTableMonth(month) }).select(['goal', 'long_goal']));
      if (data?.[0]) return data[0];
    } catch {
      // Table unknown to this version of Actual: try the other one.
    }
  }
  return null;
}

/**
 * Progress towards a goal, in cents. `months` (optional) is how many monthly
 * deposits are left to reach it; the monthly amount is rounded up to the cent,
 * so the deposits never fall short of the goal.
 */
export function goalProgress({ target, saved, months = null }) {
  const remaining = Math.max(0, target - saved);
  const percent = target > 0 ? Math.max(0, Math.floor((saved / target) * 1000) / 10) : 0;
  return {
    target,
    saved,
    remaining,
    percent,
    reached: remaining === 0,
    months: months ?? null,
    monthly: months ? Math.ceil(remaining / months) : null,
  };
}

/**
 * Reads the long-term goal of a category in `month` ("YYYY-MM"). The category
 * is matched like the balance questions (exact name, accents, suggestions);
 * `categoryId` is set when the user picked a suggestion.
 */
export async function getCategoryGoal(api, { category: requested, categoryId, month, months = null }) {
  await api.sync();
  const [categories, budgetMonth] = await Promise.all([api.getCategories(), api.getBudgetMonth(month)]);
  const category = resolveCategory(categories, requested, categoryId);
  const [definition, row] = await Promise.all([categoryDefinition(api, category.id), budgetRow(api, category.id, month)]);

  let target = longTermGoalFromDefinition(definition?.goal_def);
  if (target === null && row?.long_goal === 1 && Number.isInteger(row.goal) && row.goal > 0) target = row.goal;

  const publicCategory = { id: category.id, name: category.name };
  if (target === null) return { category: publicCategory, month, goal: null };

  const monthCategory = (budgetMonth.categoryGroups || []).flatMap((group) => group.categories || []).find((item) => item.id === category.id);
  const saved = Number.isInteger(monthCategory?.balance) ? monthCategory.balance : 0;
  return { category: publicCategory, month, goal: goalProgress({ target, saved, months }) };
}
