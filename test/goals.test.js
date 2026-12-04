import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetTableMonth, getCategoryGoal, goalProgress, longTermGoalFromDefinition } from '../src/goals.js';
import { parseMessage } from '../src/parser.js';
import { isCompleteParse } from '../src/parse-check.js';
import { normalizePlan } from '../src/ai/plan.js';
import { goalText, noGoalText } from '../src/chat-text.js';

/* ---------- Goal definition ---------- */

test('reads the long-term goal of goal_def (JSON text or array), in cents', () => {
  assert.equal(longTermGoalFromDefinition('[{"type":"goal","amount":1500,"priority":null,"directive":"goal"}]'), 150000);
  assert.equal(longTermGoalFromDefinition([{ type: 'simple', monthly: 50 }, { type: 'goal', amount: '300.50' }]), 30050);
});

test('anything that is not a goal template with a positive amount is "no goal"', () => {
  for (const value of [null, undefined, '', 'not json', '{}', '[]', '[{"type":"simple","monthly":50}]', '[{"type":"goal","amount":0}]', '[{"type":"goal","amount":"abc"}]', '[null]']) {
    assert.equal(longTermGoalFromDefinition(value), null, String(value));
  }
});

test('budget table months are integers', () => {
  assert.equal(budgetTableMonth('2026-12'), 202612);
});

/* ---------- Progress ---------- */

test('progress: saved, remaining, percent (one decimal, floored) and monthly amount rounded up', () => {
  assert.deepEqual(goalProgress({ target: 30000, saved: 18000 }), { target: 30000, saved: 18000, remaining: 12000, percent: 60, reached: false, months: null, monthly: null });
  assert.equal(goalProgress({ target: 30000, saved: 10000 }).percent, 33.3);
  const plan = goalProgress({ target: 100000, saved: 0, months: 3 });
  assert.equal(plan.monthly, 33334);
  assert.ok(plan.monthly * 3 >= plan.remaining);
});

test('progress: a reached goal needs nothing more; a negative balance counts as 0%', () => {
  const reached = goalProgress({ target: 30000, saved: 35000, months: 6 });
  assert.equal(reached.reached, true);
  assert.equal(reached.remaining, 0);
  assert.equal(reached.monthly, 0);
  assert.equal(reached.percent, 116.6);
  assert.equal(goalProgress({ target: 30000, saved: -500 }).percent, 0);
});

/* ---------- Reading from Actual ---------- */

function fakeApi({ goalDef = null, rows = {}, balance = 18000, failTable = null } = {}) {
  const calls = [];
  const categories = [{ id: 'pw', name: '1Password' }, { id: 'food', name: 'Alimentação' }];
  return {
    calls,
    q: (table) => {
      const query = { table, filters: {}, filter(expression) { Object.assign(this.filters, expression); return this; }, select() { return this; } };
      return query;
    },
    async sync() { calls.push('sync'); },
    async getCategories() { return categories; },
    async getBudgetMonth(month) {
      calls.push(`month:${month}`);
      return { categoryGroups: [{ categories: [{ id: 'pw', balance }, { id: 'food', balance: 999 }] }] };
    },
    async aqlQuery(query) {
      calls.push(`aql:${query.table}`);
      if (query.table === failTable) throw new Error('unknown table');
      if (query.table === 'categories') return { data: [{ id: query.filters.id, goal_def: query.filters.id === 'pw' ? goalDef : null }] };
      const row = rows[query.table];
      return { data: row && query.filters.month === 202612 && query.filters.category === 'pw' ? [row] : [] };
    },
  };
}

test('getCategoryGoal: goal from goal_def, saved from the category balance of the month', async () => {
  const api = fakeApi({ goalDef: JSON.stringify([{ type: 'goal', amount: 300 }]) });
  const result = await getCategoryGoal(api, { category: '1password', month: '2026-12', months: 6 });
  assert.equal(api.calls[0], 'sync');
  assert.deepEqual(result.category, { id: 'pw', name: '1Password' });
  assert.equal(result.goal.target, 30000);
  assert.equal(result.goal.saved, 18000);
  assert.equal(result.goal.remaining, 12000);
  assert.equal(result.goal.monthly, 2000);
});

test('getCategoryGoal: falls back to the long-term goal stored in the budget table (envelope or tracking)', async () => {
  const envelope = await getCategoryGoal(fakeApi({ rows: { zero_budgets: { goal: 50000, long_goal: 1 } } }), { category: '1Password', month: '2026-12' });
  assert.equal(envelope.goal.target, 50000);
  const tracking = await getCategoryGoal(fakeApi({ failTable: 'zero_budgets', rows: { reflect_budgets: { goal: 40000, long_goal: 1 } } }), { category: '1Password', month: '2026-12' });
  assert.equal(tracking.goal.target, 40000);
});

test('getCategoryGoal: a monthly target (long_goal not set) is not a long-term goal', async () => {
  const result = await getCategoryGoal(fakeApi({ rows: { zero_budgets: { goal: 5000, long_goal: null } } }), { category: '1Password', month: '2026-12' });
  assert.equal(result.goal, null);
  assert.equal(noGoalText(result.category.name).includes('1Password'), true);
});

test('getCategoryGoal: an unknown category fails like the balance questions (suggestions, categoryMiss)', async () => {
  await assert.rejects(getCategoryGoal(fakeApi(), { category: 'Netflix', month: '2026-12' }), (error) => error.categoryMiss === true);
});

test('getCategoryGoal: a suggestion picked on screen is used by id', async () => {
  const result = await getCategoryGoal(fakeApi({ goalDef: '[{"type":"goal","amount":300}]' }), { category: 'xx', categoryId: 'pw', month: '2026-12' });
  assert.equal(result.category.name, '1Password');
});

/* ---------- Texts ---------- */

test('goal texts: progress, remaining and the monthly amount when a deadline is given', () => {
  assert.match(goalText('1Password', goalProgress({ target: 30000, saved: 18000 })), /^Meta de 1Password: R\$\s180,00 de R\$\s300,00 \(60%\)\. Faltam R\$\s120,00\.$/);
  assert.match(goalText('Viagem', goalProgress({ target: 100000, saved: 40000, months: 6 })), /Para bater a meta em 6 meses, guarde R\$\s100,00 por mês\.$/);
  assert.match(goalText('Viagem', goalProgress({ target: 100000, saved: 100000, months: 6 })), /^Meta de Viagem atingida/);
});

/* ---------- Parser ---------- */

test('parser: goal progress questions', () => {
  const cases = {
    'Como está minha meta de 1Password?': '1Password',
    'como ta a meta do 1password': '1password',
    'meta 1Password': '1Password',
    'Meta da viagem': 'Viagem',
    'quanto falta para bater a meta da viagem?': 'Viagem',
    'qual o progresso da minha meta de carro?': 'Carro',
    'me mostra a meta de Reserva de emergência': 'Reserva de emergência',
  };
  for (const [message, category] of Object.entries(cases)) {
    assert.deepEqual(parseMessage(message), { kind: 'category-goal', category, months: null }, message);
  }
});

test('parser: monthly amount to reach a goal in N months, in any of the usual orders', () => {
  const cases = {
    'Quanto preciso guardar por mês para bater a meta de viagem em 6 meses?': ['Viagem', 6],
    'quanto eu preciso adicionar por mes durante 12 meses na meta do 1password': ['1password', 12],
    'Quanto tenho que colocar nos próximos três meses para a meta de Reserva de emergência': ['Reserva de emergência', 3],
  };
  for (const [message, expected] of Object.entries(cases)) {
    assert.deepEqual(parseMessage(message), { kind: 'category-goal', category: expected[0], months: expected[1] }, message);
  }
});

test('parser: deadlines it does not understand are refused, never ignored (the AI reads them)', () => {
  for (const message of ['quanto preciso guardar até junho pra meta de viagem', 'quanto preciso guardar pra meta', 'como está a meta de viagem em 200 meses']) {
    assert.throws(() => parseMessage(message), { code: 'INVALID_COMMAND' }, message);
  }
});

test('parser: other messages are unchanged', () => {
  assert.equal(parseMessage('quanto tenho em alimentação?').kind, 'category-available');
  assert.equal(parseMessage('Gastei 40 no mercado categoria metas').kind, 'transaction');
  assert.equal(parseMessage('quanto gastei com alimentação em outubro?').kind, 'search');
});

test('parse check: digits in a goal name are fine, another question is not', () => {
  assert.equal(isCompleteParse({ kind: 'category-goal', category: '1Password', months: null }).complete, true);
  assert.equal(isCompleteParse({ kind: 'category-goal', category: 'Viagem e quanto gastei', months: null }).complete, false);
});

/* ---------- AI plan ---------- */

const operation = (patch) => ({ intent: 'category_goal', transaction: null, category: null, amount: null, months: null, search: null, summary: null, ...patch });

test('AI plan: category_goal becomes a read-only goal query with optional months', () => {
  const plan = normalizePlan({ operations: [operation({ category: 'viagem', months: 6 })], draftUpdates: [], cancelDraft: false, question: null });
  assert.deepEqual(plan.operations, [{ kind: 'category-goal', category: 'Viagem', months: 6 }]);
  assert.throws(() => normalizePlan({ operations: [operation({ category: 'viagem', months: 0 })], draftUpdates: [], cancelDraft: false, question: null }), { code: 'AI_INVALID_PLAN' });
});
