import axios from 'axios';
import urls from './config.js';
import { toLocalYmdNumber, toLocalYmdString, parseWeekDateLocal } from './dateUtils';
import { monthKeyFromDateRange, monthKeyFromDate } from './orderStatusUtils';
import { roundTo2Decimals, isHoursCaseUnit } from './formatNumbers';

export function normalizeEntityId(value) {
  if (value == null || value === '') return ''
  if (typeof value === 'object') return String(value._id ?? value.id ?? '')
  return String(value)
}

function normalizeCaseName(name) {
  return String(name ?? '').trim().replace(/\s+/g, ' ')
}

/** Agent id stored on a daily log (populated doc, ObjectId, or agentId field). */
export function getLogAgentId(log) {
  return normalizeEntityId(log?.agent ?? log?.agentId)
}

/** Prefer `id` when present so assignment subdocs do not use their own `_id`. */
export function assignedCallerId(caller) {
  if (caller == null || caller === '') return ''
  if (typeof caller !== 'object') return String(caller)
  if (caller.id != null && caller.id !== '') return String(caller.id)
  return normalizeEntityId(caller)
}

export function assignedCallerIds(order) {
  const fromCallers = [...new Set((order?.assignedCallers || []).map(assignedCallerId).filter(Boolean))]
  if (fromCallers.length) return fromCallers
  return [...new Set(
    (order?.agentAssignments || []).map((a) => String(a?.id ?? a?._id ?? '')).filter(Boolean)
  )]
}

export function recordToObject(value) {
  if (!value) return {}
  if (value instanceof Map) return Object.fromEntries(value)
  if (typeof value === 'object') return value
  return {}
}

export function getStoredAgentGoal(order, agentId) {
  const aid = String(agentId ?? '')
  if (!aid) return 0
  const goals = recordToObject(order?.agentGoals)
  const direct = Number(goals[aid] ?? order?.agentGoals?.get?.(aid)) || 0
  if (direct > 0) return direct
  for (const [key, value] of Object.entries(goals)) {
    if (String(key) === aid) return Number(value) || 0
  }
  const row = (order?.agentAssignments || []).find(
    (a) => String(a?.id ?? a?._id ?? '') === aid
  )
  return Number(row?.goal) || 0
}

export function getStoredAgentRate(order, agentId) {
  const aid = String(agentId ?? '')
  if (!aid) return 0
  const rates = recordToObject(order?.agentRates || order?.agentPrices || order?.agentsPrice)
  const direct = Number(rates[aid]) || 0
  if (direct > 0) return direct
  const row = (order?.agentAssignments || []).find(
    (a) => String(a?.id ?? a?._id ?? '') === aid
  )
  return Number(row?.rate) || 0
}

/** Month unit goal shown on Assign Goals / dashboard: stored monthly, else assigned units. */
export function getOrderMonthGoalUnits(order) {
  const stored = Number(order?.monthlyGoal ?? order?.totalQuantity) || 0
  if (stored > 0) return stored
  return getDistributedAssignedGoals(order)
}

/** Sum of personal unit goals for callers actually on the order (ignore leftover keys). */
export function getDistributedAssignedGoals(order) {
  const goals = order?.agentGoals || {}
  const ids = assignedCallerIds(order)
  if (ids.length) {
    return ids.reduce((sum, id) => sum + (Number(getStoredAgentGoal(order, id)) || 0), 0)
  }
  return Object.values(goals).reduce((sum, val) => sum + (Number(val) || 0), 0)
}

export function getMonthlyAgentGoalsMap(order) {
  return recordToObject(order?.monthlyAgentGoals)
}

function sumAgentGoalMap(monthGoals, order) {
  const map = recordToObject(monthGoals)
  const ids = assignedCallerIds(order)
  const keys = ids.length ? ids : Object.keys(map)
  return roundTo2Decimals(keys.reduce((sum, id) => sum + (Number(map[id]) || 0), 0))
}

/** Explicit per-month assignment, or null if that month was never saved. */
export function getStoredAgentGoalForMonth(order, agentId, monthKey) {
  const key = String(monthKey || '').slice(0, 7)
  if (!key) return null
  const byMonth = getMonthlyAgentGoalsMap(order)
  if (!Object.prototype.hasOwnProperty.call(byMonth, key)) return null
  const monthGoals = recordToObject(byMonth[key])
  const aid = String(agentId ?? '')
  if (!aid) return 0
  if (Object.prototype.hasOwnProperty.call(monthGoals, aid)) {
    return Number(monthGoals[aid]) || 0
  }
  for (const [k, value] of Object.entries(monthGoals)) {
    if (String(k) === aid) return Number(value) || 0
  }
  return 0
}

export function mergeMonthlyAgentGoals(existing, monthKey, goalsByAgent) {
  const key = String(monthKey || '').slice(0, 7)
  const next = { ...recordToObject(existing) }
  if (!key) return next
  next[key] = { ...recordToObject(goalsByAgent) }
  return next
}

export function sumMonthlyAgentGoalsBeforeMonth(order, monthKey) {
  const prefix = String(monthKey || '').slice(0, 7)
  const byMonth = getMonthlyAgentGoalsMap(order)
  let sum = 0
  for (const [k, goals] of Object.entries(byMonth)) {
    if (String(k).slice(0, 7) < prefix) sum += sumAgentGoalMap(goals, order)
  }
  return roundTo2Decimals(sum)
}

export function sumAllMonthlyAgentGoals(order, overlayMonthKey, overlayGoals) {
  const byMonth = { ...getMonthlyAgentGoalsMap(order) }
  const overlayKey = String(overlayMonthKey || '').slice(0, 7)
  if (overlayKey) byMonth[overlayKey] = overlayGoals
  let sum = 0
  for (const goals of Object.values(byMonth)) {
    sum += sumAgentGoalMap(goals, order)
  }
  return roundTo2Decimals(sum)
}

/** Campaign goal minus planned monthly assignments (optional live overlay for the month being edited). */
export function getUnplannedCampaignUnits(order, overlayMonthKey, overlayGoals) {
  const goal = resolveCampaignGoalUnits(order)
  const assigned = sumAllMonthlyAgentGoals(order, overlayMonthKey, overlayGoals)
  return Math.max(0, roundTo2Decimals((Number(goal) || 0) - assigned))
}

/**
 * Unused personal assignment that carries into monthKey for this agent only.
 * monthlyAgentGoals values are extra hours for that month (not including leftover).
 * Carried leftover = extras from earlier months − this agent's completed units before monthKey.
 */
export function getCarriedAssignmentIntoMonth(order, agentId, dailyLogs = [], monthKey = '') {
  const aid = String(agentId ?? '')
  const prefix = String(monthKey || '').slice(0, 7)
  if (!order || !aid || prefix.length < 7) return 0
  if (!orderSpansMultipleMonths(order) && !order?.isMultiMonth) return 0

  const monthsBefore = getOrderMonths(order).filter((m) => String(m.monthKey) < prefix)
  if (!monthsBefore.length) return 0

  let assignedBefore = 0
  let sawExplicit = false
  for (const month of monthsBefore) {
    const extra = getStoredAgentGoalForMonth(order, aid, month.monthKey)
    if (extra != null) {
      sawExplicit = true
      assignedBefore += Number(extra) || 0
    }
  }

  const priorCompleted = sumAgentCompletedUnitsBeforeMonthKey(order, aid, dailyLogs || [], prefix)
  if (sawExplicit) {
    return roundTo2Decimals(Math.max(0, assignedBefore - priorCompleted))
  }

  const stored = getStoredAgentGoal(order, aid)
  if (stored > 0) {
    return roundTo2Decimals(Math.max(0, stored - priorCompleted))
  }
  return 0
}

/**
 * Match a daily log to a campaign for month progress.
 * Copied / overlapping order rows for the same case are grouped into one
 * dashboard row, so a log that points at a sibling order id still counts
 * when case id (or case name + unit) matches.
 */
export function logMatchesOrderForMonthRevenue(log, order) {
  if (!log || !order) return false

  const orderId = normalizeEntityId(order._id ?? order.id)
  const logOrderId = normalizeEntityId(log.order?._id ?? log.order ?? log.orderId)
  if (logOrderId && orderId && logOrderId === orderId) return true

  const logUnit = String(log.caseUnit || log.case_unit || '')
  const orderUnit = String(order.caseUnit || '')
  const unitOk = !logUnit || !orderUnit || logUnit === orderUnit

  const logCaseId = normalizeEntityId(log.caseId ?? log.case?._id)
  const orderCaseId = normalizeEntityId(order.caseId)
  if (logCaseId && orderCaseId && logCaseId === orderCaseId && unitOk) return true

  const logCase = normalizeCaseName(log.caseName || log.case)
  const orderCase = normalizeCaseName(order.caseName)
  if (logCase && orderCase && logCase === orderCase && unitOk) return true

  return false
}

export function getSelectedMonthBounds(dateRange) {
  if (!Array.isArray(dateRange) || dateRange.length < 2) return null
  return {
    monthStart: parseWeekDateLocal(dateRange[0], false),
    monthEnd: parseWeekDateLocal(dateRange[1], true),
  }
}

/** Calling hours logged on a daily log (`call_time`). */
export function getLogCallHours(log) {
  const n = Number(log?.call_time ?? log?.callTime ?? 0)
  return Number.isFinite(n) ? n : 0
}

/**
 * Completed units used for Results / revenue.
 * Hours cases prefer calling hours so Results now matches Hours worked.
 * Older logs with no call_time still fall back to `hours` then `quantityCompleted`.
 */
export function getLogCompletedUnits(log, caseUnit) {
  if (!log) return 0
  const unit = String(caseUnit || log.caseUnit || log.case_unit || '')
  if (isHoursCaseUnit(unit)) {
    const callHours = getLogCallHours(log)
    if (callHours > 0) return callHours
    const hours = Number(log.hours)
    if (Number.isFinite(hours) && hours > 0) return hours
    const qty = Number(log.quantityCompleted)
    return Number.isFinite(qty) ? qty : 0
  }
  if (/^interview(s)?$/i.test(unit)) {
    const n = Number(log.completedInterviews ?? log.interviews ?? log.quantityCompleted ?? 0)
    return Number.isFinite(n) ? n : 0
  }
  if (/^a[-_\s]?leads?$/i.test(unit)) {
    const n = Number(log.aLeads ?? log.quantityCompleted ?? 0)
    return Number.isFinite(n) ? n : 0
  }
  const qty = Number(log.quantityCompleted)
  return Number.isFinite(qty) ? qty : 0
}

/** Sum completed units from dailyLogs for one order within a selected month. */
export function computeOrderQuantityForMonth(order, dailyLogs, dateRange) {
  if (!order || !Array.isArray(dailyLogs) || !dateRange) return 0
  const bounds = getSelectedMonthBounds(dateRange)
  if (!bounds) return 0
  const startN = toLocalYmdNumber(bounds.monthStart)
  const endN = toLocalYmdNumber(bounds.monthEnd)
  if (startN == null || endN == null) return 0

  return dailyLogs
    .filter((log) => {
      const logN = toLocalYmdNumber(log.date)
      if (logN == null) return false
      return logMatchesOrderForMonthRevenue(log, order) && logN >= startN && logN <= endN
    })
    .reduce((sum, log) => sum + getLogCompletedUnits(log, order?.caseUnit), 0)
}

export function computeOrderRevenueForMonth(order, dailyLogs, dateRange) {
  const qty = computeOrderQuantityForMonth(order, dailyLogs, dateRange)
  return qty * (Number(order?.pricePerUnit) || 0)
}

export function getAgentsInCase(caseName, agents) {
  const agentList = agents.filter(agent => agent.case.includes(caseName));
  return agentList
}

export function groupAgentsStatsByMonth(agents) {
  const groupedByMonth = {};

  agents.forEach(agent => {
    if (!agent.calling_date || !agent.calling_date.start) {
      console.warn(`Stat for agent ${agent.name} is missing calling_date.`);
      return;
    }

    // Create a month key in the format YYYY-MM
    const statDate = new Date(agent.calling_date.start);
    const monthKey = `${statDate.getFullYear()}-${String(statDate.getMonth() + 1).padStart(2, '0')}`;

    // Initialize the month group if it doesn't exist
    if (!groupedByMonth[monthKey]) {
      groupedByMonth[monthKey] = [];
    }

    // Find or create the agent entry for this month
    let agentEntry = groupedByMonth[monthKey].find(a => a.name === agent.name);
    if (!agentEntry) {
      agentEntry = {
        name: agent.name,
        case: agent.case,
        meetings: 0,
        calls_made: 0,
        call_time: 0,
        outgoing_calls: 0,
        answered_calls: 0,
        response_rate: 0,
        calling_date: monthKey,
      };
      groupedByMonth[monthKey].push(agentEntry);
    }

    // Aggregate the stats for the agent in this month
    agentEntry.meetings += agent.meetings || 0;
    agentEntry.calls_made += agent.calls_made || 0;
    agentEntry.call_time += agent.call_time || 0;
    agentEntry.outgoing_calls += agent.outgoing_calls || 0;
    agentEntry.answered_calls += agent.answered_calls || 0;

    // Calculate response rate
    agentEntry.response_rate = agentEntry.outgoing_calls > 0
      ? parseFloat(((agentEntry.answered_calls / agentEntry.outgoing_calls) * 100).toFixed(2))
      : 0;
  });

  return groupedByMonth;
}

export function getAggregatedStats(selectedDateRange, agentsStatsByMonth) {
    
    // Aggregate the stats for the agents
    const totals = {
      meetings: 0,
      calls_made: 0,
      call_time: 0,
      outgoing_calls: 0,
      answered_calls: 0,
      response_rate: 0,
    };

    agentsStatsByMonth.forEach(agent => {
      totals.meetings += agent.meetings || 0;
      totals.calls_made += agent.calls_made || 0;
      totals.call_time += agent.call_time || 0;
      totals.outgoing_calls += agent.outgoing_calls || 0;
      totals.answered_calls += agent.answered_calls || 0;
    });

    // Calculate the overall response rate
    totals.response_rate = totals.outgoing_calls > 0
      ? parseFloat(((totals.answered_calls / totals.outgoing_calls) * 100).toFixed(2))
      : 0;
      
    return totals;
  }

export function populateCasesSortedByAgent(agentStats, selectedAgent) {
    return agentStats.filter(singleCase => singleCase.name.includes(selectedAgent));
  }
  
  export function populateCaseStatsGroupedByCase(casesSortedByAgent) {
    return casesSortedByAgent.reduce((acc, singleCase) => {
      const caseId = singleCase.case;
      if (!acc[caseId]) {
        acc[caseId] = [];
      }
      acc[caseId].push(singleCase);
      return acc;
    }, {});
  }
  
  export function populateCaseStatsGroupedByMonth(caseStatsGroupedByCase) {
    return Object.values(caseStatsGroupedByCase).flatMap(caseEntries => {
      return Object.values(caseEntries.reduce((acc, singleCase) => {
        const caseDate = new Date(singleCase.calling_date.start);
        const caseMonth = caseDate.getMonth() + 1;
        const caseYear = caseDate.getFullYear();
        const monthKey = `${caseYear}-${caseMonth}`;
  
        if (!acc[monthKey]) {
          acc[monthKey] = {
            name: singleCase.name,
            case: singleCase.case, 
            caseId: singleCase.case,
            calling_date: monthKey,
            meetings: 0,
            calls_made: 0,
            call_time: 0,
            outgoing_calls: 0,
            answered_calls: 0,
            response_rate: 0,
          };
        }
  
        acc[monthKey].meetings += singleCase.meetings || 0;
        acc[monthKey].calls_made += singleCase.calls_made || 0;
        acc[monthKey].call_time += singleCase.call_time || 0;
        acc[monthKey].outgoing_calls += singleCase.outgoing_calls || 0;
        acc[monthKey].answered_calls += singleCase.answered_calls || 0;
  
        acc[monthKey].response_rate = acc[monthKey].outgoing_calls > 0
          ? parseFloat(((acc[monthKey].answered_calls / acc[monthKey].outgoing_calls) * 100).toFixed(2))
          : 0;
        
        return acc;
      }, {}));
    });
  }
  
  export function filterCaseStatsGroupedByMonth(caseStatsGroupedByMonth, startDate, endDate) {
    const filterStart = startDate || new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const filterEnd = endDate || new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0);
  
    return caseStatsGroupedByMonth.filter(stat => {
      const statDate = new Date(stat.calling_date);
      return statDate >= filterStart && statDate <= filterEnd;
    });
  }
  
  export function populateCaseStatsYTD(caseStatsGroupedByMonth) {
    const currentYear = new Date().getFullYear();
    
    let statsYTD = Object.values(caseStatsGroupedByMonth).reduce((acc, singleCase) => {
      const caseId = singleCase.caseId;
      const caseYear = parseInt(singleCase.calling_date.split('-')[0]);
      if (caseYear !== currentYear) return acc;
  
      if (!acc[caseId]) {
        acc[caseId] = {
          caseId,
          meetings: 0,
          calls_made: 0,
          call_time: 0,
          outgoing_calls: 0,
          answered_calls: 0,
          response_rate: 0
        };
      }
  
      acc[caseId].meetings += singleCase.meetings;
      acc[caseId].calls_made += singleCase.calls_made;
      acc[caseId].call_time += singleCase.call_time;
      acc[caseId].outgoing_calls += singleCase.outgoing_calls;
      acc[caseId].answered_calls += singleCase.answered_calls;
  
      return acc;
    }, {});
  
    return Object.values(statsYTD).map(caseObj => ({
      ...caseObj,
      response_rate: caseObj.outgoing_calls > 0
        ? parseFloat(((caseObj.answered_calls / caseObj.outgoing_calls) * 100).toFixed(2))
        : 0
    }));
  }
  
  export function getCurrentMonthDateRange() {
    const now = new Date();
    return [
      new Date(now.getFullYear(), now.getMonth(), 1),
      new Date(now.getFullYear(), now.getMonth() + 1, 0)
    ];
  }
  /**
   * Fetch weekly goals for an agent and month.
   * @param {string} agentIdOrName - Agent ID or name for the request
   * @param {string} monthKey - "YYYY-MM"
   * @param {string} [agentName] - If provided, used for path-style fallback (some backends expect name in path)
   * @returns {Promise<Array>} Array of goal objects (or empty array)
   */
  export async function fetchAgentgoalsByAgentAndMonth(agentIdOrName, monthKey, agentName) {
    function toArray(data) {
      if (Array.isArray(data)) return data;
      if (data && Array.isArray(data.data)) return data.data;
      if (data && Array.isArray(data.goals)) return data.goals;
      if (data && Array.isArray(data.results)) return data.results;
      return [];
    }
    // 1) Try spec-style: GET agentGoals?agentId=xxx&monthKey=YYYY-MM
    try {
      const url = `${urls.backEndURL}/agentGoals?agentId=${encodeURIComponent(agentIdOrName)}&monthKey=${encodeURIComponent(monthKey)}`;
      const response = await axios.get(url);
      return toArray(response.data);
    } catch (_) {}
    // 2) Fallback: path-style GET agentgoals/:id?month= (try id then name)
    for (const id of [agentIdOrName, agentName].filter(Boolean)) {
      if (!id) continue;
      try {
        const fallbackUrl = `${urls.backEndURL}/agentgoals/${encodeURIComponent(id)}?month=${encodeURIComponent(monthKey)}`;
        const response = await axios.get(fallbackUrl);
        return toArray(response.data);
      } catch (_) {}
    }
    return [];
  }

  /**
   * Estimated revenue (€) for an order — Assign Goals month units × price.
   * Not inflated by assigned agent goals.
   */
  export function ordersDashboardRevenueGoalEuros(order) {
    const pricePerUnit = Number(order?.pricePerUnit) || 0
    return getOrderMonthGoalUnits(order) * pricePerUnit
  }

  /** Revenue goal (€) for a specific calendar month — Assign Goals units × price wins. */
  export function ordersDashboardRevenueGoalEurosForMonth(order, dateRangeOrMonthKey) {
    const fromUnits = ordersDashboardRevenueGoalEuros(order)
    if (fromUnits > 0) return fromUnits
    const monthKey =
      typeof dateRangeOrMonthKey === 'string'
        ? String(dateRangeOrMonthKey).slice(0, 7)
        : monthKeyFromDateRange(dateRangeOrMonthKey)
    const monthlyGoals = order?.monthlyRevenueGoals || {}
    if (monthKey && monthlyGoals[monthKey] != null && monthlyGoals[monthKey] !== '') {
      const fromMap = Number(monthlyGoals[monthKey])
      if (Number.isFinite(fromMap) && fromMap >= 0) return fromMap
    }
    return fromUnits
  }

  /** Sum of personal unit goals × price for one order row. */
  export function assignedAgentGoalEuros(order) {
    const price = Number(order?.pricePerUnit) || 0
    return getDistributedAssignedGoals(order) * price
  }

  /**
   * Assigned € across duplicate campaign rows for one month: one amount per agent
   * (max if the same agent appears on parent + copy).
   */
  export function assignedAgentGoalEurosForGroup(orders) {
    const byAgent = new Map()
    for (const order of orders || []) {
      const price = Number(order?.pricePerUnit) || 0
      const ids = assignedCallerIds(order)
      const keys = ids.length ? ids : Object.keys(order?.agentGoals || {})
      for (const id of keys) {
        const euros = (Number(getStoredAgentGoal(order, id)) || 0) * price
        const key = String(id)
        byAgent.set(key, Math.max(byAgent.get(key) || 0, euros))
      }
    }
    return [...byAgent.values()].reduce((sum, v) => sum + v, 0)
  }

  /**
   * Estimated € for a campaign in a month: case monthly goal × price
   * (not inflated by assigned agent goals).
   */
  export function estimatedRevenueEurosForCampaignGroup(orders, representative, dateRangeOrMonthKey) {
    return ordersDashboardRevenueGoalEurosForMonth(representative, dateRangeOrMonthKey)
  }

  /** Group key for the same campaign (case + unit + price). */
  export function orderCampaignGroupKey(order) {
    return `${String(order?.caseId ?? '')}|${String(order?.caseUnit ?? '')}|${Number(order?.pricePerUnit ?? 0)}`
  }

  /**
   * When several order rows overlap a month (e.g. multi-month parent + monthly copy),
   * prefer the row whose startDate is in the viewed month.
   */
  export function pickRepresentativeOrderForMonthView(orders, viewMonthKey) {
    if (!Array.isArray(orders) || !orders.length) return null
    if (orders.length === 1) return orders[0]
    const goalUnits = (o) => getOrderMonthGoalUnits(o)
    const inMonth = orders.filter((o) => monthKeyFromDate(o?.startDate) === viewMonthKey)
    const inMonthWithGoal = inMonth.filter((o) => goalUnits(o) > 0)
    if (inMonthWithGoal.length) {
      return [...inMonthWithGoal].sort((a, b) => goalUnits(b) - goalUnits(a))[0]
    }
    if (inMonth.length) return inMonth[0]
    const withGoal = orders.filter((o) => goalUnits(o) > 0)
    const pool = withGoal.length ? withGoal : orders
    return [...pool].sort(
      (a, b) => new Date(b.startDate || 0).getTime() - new Date(a.startDate || 0).getTime()
    )[0]
  }

  /** Group overlapping campaign orders for one month view. */
  export function groupOrderCampaignsForMonthView(orders, dateRange) {
    const viewMonthKey = monthKeyFromDateRange(dateRange)
    const groups = new Map()
    for (const order of orders || []) {
      const key = orderCampaignGroupKey(order)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(order)
    }
    return [...groups.values()].map((group) => ({
      orders: group,
      representative: pickRepresentativeOrderForMonthView(group, viewMonthKey),
    }))
  }

  /**
   * Check if an order spans multiple months
   * @param {Object} order - Order object with startDate and deadline
   * @returns {boolean} - True if order spans multiple months
   */
  export function orderSpansMultipleMonths(order) {
    if (!order.startDate || !order.deadline) return false;

    const start = parseWeekDateLocal(order.startDate, false);
    const end = parseWeekDateLocal(order.deadline, false);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) return false;

    return start.getFullYear() !== end.getFullYear() ||
           start.getMonth() !== end.getMonth();
  }

  /**
   * Get all local-calendar months an order spans.
   * Date strings are YYYY-MM-DD in local time (never toISOString — that shifts UTC+).
   * @param {Object} order - Order object with startDate and deadline
   * @returns {Array} - Array of month objects with {year, month, startDate, endDate}
   */
  export function getOrderMonths(order) {
    if (!order.startDate || !order.deadline) return [];

    const start = parseWeekDateLocal(order.startDate, false);
    const end = parseWeekDateLocal(order.deadline, true);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) return [];

    const months = [];
    let year = start.getFullYear();
    let month = start.getMonth();

    while (year < end.getFullYear() || (year === end.getFullYear() && month <= end.getMonth())) {
      const firstOfMonth = new Date(year, month, 1, 0, 0, 0, 0);
      const lastOfMonth = new Date(year, month + 1, 0, 23, 59, 59, 999);
      const monthStart = start.getTime() > firstOfMonth.getTime() ? start : firstOfMonth;
      const monthEnd = end.getTime() < lastOfMonth.getTime() ? end : lastOfMonth;

      months.push({
        year,
        month: month + 1, // 1-indexed for display
        monthKey: `${year}-${String(month + 1).padStart(2, '0')}`,
        startDate: monthStart,
        endDate: monthEnd,
        startDateStr: toLocalYmdString(monthStart),
        endDateStr: toLocalYmdString(monthEnd),
      });

      month += 1;
      if (month > 11) {
        month = 0;
        year += 1;
      }
    }

    return months;
  }

  /**
   * Calculate progress per month for an order
   * @param {Object} order - Order object
   * @param {Array} dailyLogs - Array of daily log objects
   * @returns {Array} - Array of monthly progress objects
   */
  // Helper function to check if an order is a test case
  function isTestCase(order) {
    if (!order) return false;
    const caseType = String(order.caseType || '').toLowerCase();
    if (caseType.includes('test')) return true;
    const caseName = String(order.caseName || '').toLowerCase();
    if (caseName.includes('test')) return true;
    if (order.isTest === true || order.test === true) return true;
    return false;
  }

  export function calculateMonthlyProgress(order, dailyLogs) {
    if (!order || !dailyLogs || !Array.isArray(dailyLogs)) return [];
    
    const months = getOrderMonths(order);
    if (!months || months.length === 0) return [];
    
    const isTest = isTestCase(order);
    
    const monthlyProgress = months.map(monthInfo => {
      const monthStartYmd = toLocalYmdNumber(monthInfo.startDateStr);
      const monthEndYmd = toLocalYmdNumber(monthInfo.endDateStr);

      const monthLogs = dailyLogs.filter(log => {
        if (!logMatchesOrderForMonthRevenue(log, order)) return false;
        const logYmd = toLocalYmdNumber(log.date);
        return (
          logYmd != null &&
          monthStartYmd != null &&
          monthEndYmd != null &&
          logYmd >= monthStartYmd &&
          logYmd <= monthEndYmd
        );
      });
      
      const quantityCompleted = monthLogs.reduce(
        (sum, log) => sum + getLogCompletedUnits(log, order.caseUnit),
        0
      );
      
      // Calculate revenue for this month (only exclude revenue if order is a test case)
      const unitPrice = Number(order.pricePerUnit || 0);
      const revenue = isTest ? 0 : quantityCompleted * unitPrice;
      
      return {
        ...monthInfo,
        quantityCompleted,
        revenue,
        logCount: monthLogs.length
      };
    });

    const campaignGoalRaw = Number(order?.campaignGoal ?? order?.campaign_goal);
    const campaignGoal =
      Number.isFinite(campaignGoalRaw) && campaignGoalRaw > 0
        ? campaignGoalRaw
        : getOrderMonthGoalUnits(order);
    let completedBefore = 0;
    return monthlyProgress.map((month) => {
      const qty = Number(month.quantityCompleted) || 0;
      const leftover = Math.max(0, roundTo2Decimals((Number(campaignGoal) || 0) - completedBefore));
      const remainingAfter = Math.max(0, roundTo2Decimals(leftover - qty));
      const price = Number(order?.pricePerUnit) || 0;
      const monthRevenueGoal = leftover * price;
      const percentageToGoal =
        leftover > 0 ? Math.round((qty / leftover) * 100) : 0;
      completedBefore += qty;
      return {
        ...month,
        monthGoalUnits: leftover,
        remainingAfter,
        monthRevenueGoal,
        percentageToGoal,
      };
    });
  }

/** Sum completed units across all months of a campaign (from breakdown or daily logs). */
export function getCampaignCompletedUnits(order, dailyLogs, monthlyBreakdown) {
  if (!order) return 0
  if (Array.isArray(monthlyBreakdown) && monthlyBreakdown.length) {
    return monthlyBreakdown.reduce((sum, m) => sum + (Number(m.quantityCompleted) || 0), 0)
  }
  const progress = calculateMonthlyProgress(order, dailyLogs || [])
  return progress.reduce((sum, m) => sum + (Number(m.quantityCompleted) || 0), 0)
}

/** Completed units in calendar months strictly before beforeMonthKey (YYYY-MM). */
export function getCompletedUnitsBeforeMonthKey(order, dailyLogs, beforeMonthKey, monthlyBreakdown) {
  if (!order || !beforeMonthKey) return 0
  const prefix = String(beforeMonthKey).slice(0, 7)
  if (prefix.length < 7) return 0
  let breakdown = monthlyBreakdown
  if (!Array.isArray(breakdown) || !breakdown.length) {
    breakdown = calculateMonthlyProgress(order, dailyLogs || [])
  }
  return breakdown.reduce((sum, m) => {
    if (String(m.monthKey) < prefix) {
      return sum + (Number(m.quantityCompleted) || 0)
    }
    return sum
  }, 0)
}

/** Campaign units still available (campaign goal minus all logged usage). */
export function getCampaignRemainingUnits(order, dailyLogs, campaignGoal, monthlyBreakdown) {
  const goal = Number(campaignGoal) || 0
  if (goal <= 0) return 0
  const completed = getCampaignCompletedUnits(order, dailyLogs, monthlyBreakdown)
  return Math.max(0, roundTo2Decimals(goal - completed))
}

/** Campaign units still open at the start of monthKey (YYYY-MM). */
export function getCampaignRemainingUnitsAtMonthStart(
  order,
  dailyLogs,
  campaignGoal,
  monthKey,
  monthlyBreakdown
) {
  const goal = Number(campaignGoal) || 0
  if (goal <= 0) return 0
  const prior = getCompletedUnitsBeforeMonthKey(order, dailyLogs, monthKey, monthlyBreakdown)
  return Math.max(0, roundTo2Decimals(goal - prior))
}

/**
 * This agent's completed units in campaign months strictly before monthKey.
 * Uses the same local-calendar buckets as calculateMonthlyProgress so leftover
 * is not wiped by logs outside the order range (that caused 6/0 vs team 6/6).
 */
export function sumAgentCompletedUnitsBeforeMonthKey(order, agentId, dailyLogs, monthKey) {
  const aid = String(agentId ?? '')
  const prefix = String(monthKey || '').slice(0, 7)
  if (!order || !aid || prefix.length < 7 || !Array.isArray(dailyLogs)) return 0

  const months = getOrderMonths(order).filter((m) => String(m.monthKey) < prefix)
  if (!months.length) return 0

  const seen = new Set()
  let units = 0
  for (const log of dailyLogs) {
    const logAgentId = getLogAgentId(log)
    if (logAgentId !== aid) continue
    if (!logMatchesOrderForMonthRevenue(log, order)) continue
    const logYmd = toLocalYmdNumber(log.date)
    if (logYmd == null) continue
    const inPriorBucket = months.some((m) => {
      const start = toLocalYmdNumber(m.startDateStr)
      const end = toLocalYmdNumber(m.endDateStr)
      return start != null && end != null && logYmd >= start && logYmd <= end
    })
    if (!inPriorBucket) continue
    const key = `${log.date}_${logAgentId}_${log.caseName}_${log._id || log.id}`
    if (seen.has(key)) continue
    seen.add(key)
    units += getLogCompletedUnits(log, order.caseUnit)
  }
  return units
}

/**
 * Max team goal units assignable/split for an order in Assign Goals.
 * Multi-month: campaign remaining at the start of the viewed month (so that month
 * can still be redistributed). Without monthKey, remaining after all logs.
 */
export function getAssignableGoalCap(order, dailyLogs, campaignGoal, monthKey) {
  const monthlyCap = getOrderMonthGoalUnits(order)
  if (!orderSpansMultipleMonths(order) && !order?.isMultiMonth) {
    return monthlyCap
  }
  const goal = Number(campaignGoal) || 0
  if (goal <= 0) return monthlyCap
  const remaining = monthKey
    ? getCampaignRemainingUnitsAtMonthStart(
        order,
        dailyLogs,
        goal,
        monthKey,
        order?.monthlyBreakdown
      )
    : getCampaignRemainingUnits(order, dailyLogs, goal, order?.monthlyBreakdown)
  const key = String(monthKey || '').slice(0, 7)
  if (!key || !Object.keys(getMonthlyAgentGoalsMap(order)).length) return remaining
  const plannedCap = Math.max(0, roundTo2Decimals(goal - sumMonthlyAgentGoalsBeforeMonth(order, key)))
  return roundTo2Decimals(Math.min(remaining, plannedCap))
}

/** Campaign-lifetime unit goal (falls back to monthly/assigned total). */
export function resolveCampaignGoalUnits(order) {
  const raw = Number(order?.campaignGoal ?? order?.campaign_goal)
  if (Number.isFinite(raw) && raw > 0) return raw
  return getOrderMonthGoalUnits(order)
}

/**
 * Sum completed units for an order in one calendar month (YYYY-MM).
 * Optionally filter to one agent. Dedupes identical log rows.
 */
export function sumOrderUnitsInMonth(order, dailyLogs = [], monthKey = '', agentId = null) {
  const key = String(monthKey || '').slice(0, 7)
  if (!order || key.length < 7 || !Array.isArray(dailyLogs)) return 0
  const aid = agentId != null && agentId !== '' ? String(agentId) : null
  const seen = new Set()
  let units = 0
  for (const log of dailyLogs) {
    if (!logMatchesOrderForMonthRevenue(log, order)) continue
    if (aid) {
      const logAgentId = getLogAgentId(log)
      if (logAgentId !== aid) continue
    }
    const logMonth = monthKeyFromDate(log.date)
    if (logMonth !== key) continue
    const dedupeKey = `${log.date}_${log.agentName || log.agent}_${log.caseName}_${log._id || log.id}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    units += getLogCompletedUnits(log, order?.caseUnit)
  }
  return units
}

/**
 * Team progress for one calendar month on a campaign.
 * Multi-month: denominator is campaign leftover at month start (0 once the
 * campaign goal is already met); numerator is units completed in that month.
 * Single-month: teamGoal is the monthly order goal; teamUnits are that month's logs.
 */
export function getTeamMonthProgress(order, dailyLogs = [], monthKey = '') {
  const key = String(monthKey || '').slice(0, 7)
  const isMulti = orderSpansMultipleMonths(order) || order?.isMultiMonth
  const campaignGoal = resolveCampaignGoalUnits(order)
  if (isMulti) {
    const monthlyBreakdown = calculateMonthlyProgress(order, dailyLogs || [])
    const row = key.length >= 7
      ? monthlyBreakdown.find((m) => String(m.monthKey) === key)
      : null
    return {
      isMultiMonth: true,
      campaignGoal,
      teamGoal: row
        ? Number(row.monthGoalUnits) || 0
        : (key.length >= 7 ? 0 : getOrderMonthGoalUnits(order)),
      teamUnits: row ? Number(row.quantityCompleted) || 0 : 0,
      monthlyBreakdown,
    }
  }
  return {
    isMultiMonth: false,
    campaignGoal,
    teamGoal: getOrderMonthGoalUnits(order),
    teamUnits: key.length >= 7 ? sumOrderUnitsInMonth(order, dailyLogs, key) : 0,
    monthlyBreakdown: null,
  }
}

/**
 * Personal unit goal for the viewed month. Applies to every case.
 * Single-month: stored agentGoals.
 * Multi-month leftover stays with THIS agent only (never split / auto-given):
 * - If agentGoals already are this month's leftover (e.g. Elina 6 + Maria 5 = 11),
 *   use stored as the month goal. Do not subtract earlier months (that caused 6/0).
 * - If agentGoals are still campaign-lifetime totals, carry unused (stored − prior).
 * - If unused is 0 but leftover remains and this is the only assigned caller,
 *   leftover stays with that agent (0/6 then 6/6, never 6/0).
 */
export function getScaledAgentGoalForMonth(order, agentId, dailyLogs = [], monthKey = '') {
  const aid = String(agentId ?? '')
  const stored = getStoredAgentGoal(order, aid)
  const key = String(monthKey || '').slice(0, 7)
  const unitsThisMonth = key.length >= 7
    ? sumOrderUnitsInMonth(order, dailyLogs || [], key, aid)
    : 0
  const atLeastWorked = (goal) => roundTo2Decimals(Math.max(Number(goal) || 0, unitsThisMonth))

  if (!orderSpansMultipleMonths(order) && !order?.isMultiMonth) return atLeastWorked(stored)
  if (key.length < 7) return atLeastWorked(stored)

  const leftover = Number(getTeamMonthProgress(order, dailyLogs || [], key).teamGoal) || 0
  if (leftover <= 0) return atLeastWorked(0)

  const extra = getStoredAgentGoalForMonth(order, aid, key)
  const carried = getCarriedAssignmentIntoMonth(order, aid, dailyLogs || [], key)
  if (extra != null) {
    return atLeastWorked(Math.min((Number(extra) || 0) + carried, leftover))
  }
  if (Object.keys(getMonthlyAgentGoalsMap(order)).length) {
    return atLeastWorked(Math.min(carried, leftover))
  }

  const assignedTotal = getDistributedAssignedGoals(order)
  if (stored > 0 && assignedTotal > 0 && assignedTotal <= leftover + 0.009) {
    return atLeastWorked(Math.min(stored, leftover))
  }

  if (stored > 0) {
    const prior = sumAgentCompletedUnitsBeforeMonthKey(order, aid, dailyLogs || [], key)
    const personalRemaining = roundTo2Decimals(Math.max(0, stored - prior))
    if (personalRemaining > 0) {
      return atLeastWorked(Math.min(personalRemaining, leftover))
    }
  }

  const ids = assignedCallerIds(order)
  const isSoloAssigned = ids.length === 1 && (ids[0] === aid || stored <= 0)
  if (isSoloAssigned) return atLeastWorked(leftover)
  return atLeastWorked(0)
}

/**
 * Fill missing monthlyAgentGoals from current leftover / assignment data
 * so Assign Goals month forms show the same numbers as My results.
 * Existing saved months are left unchanged. Extras are stored without
 * carried leftover so later months still auto-add unused hours.
 */
export function hydrateMonthlyAgentGoals(order, dailyLogs = []) {
  if (!order) return order
  if (!orderSpansMultipleMonths(order) && !order?.isMultiMonth) return order
  const months = getOrderMonths(order)
  const ids = assignedCallerIds(order)
  if (!months.length || !ids.length) return order

  let map = { ...getMonthlyAgentGoalsMap(order) }
  const working = { ...order, monthlyAgentGoals: map }
  let changed = false

  for (const month of months) {
    const key = String(month.monthKey || '').slice(0, 7)
    if (!key || Object.prototype.hasOwnProperty.call(map, key)) continue
    const extras = {}
    for (const id of ids) {
      const total = getScaledAgentGoalForMonth(working, id, dailyLogs || [], key)
      const carried = getCarriedAssignmentIntoMonth(working, id, dailyLogs || [], key)
      extras[String(id)] = Math.max(0, roundTo2Decimals((Number(total) || 0) - carried))
    }
    map = { ...map, [key]: extras }
    working.monthlyAgentGoals = map
    changed = true
  }

  if (!changed) return order
  return { ...working, monthlyAgentGoals: map }
}

export function sumMonthlyAgentGoalsAfterMonth(order, monthKey) {
  const prefix = String(monthKey || '').slice(0, 7)
  const byMonth = getMonthlyAgentGoalsMap(order)
  let sum = 0
  for (const [k, goals] of Object.entries(byMonth)) {
    if (String(k).slice(0, 7) > prefix) sum += sumAgentGoalMap(goals, order)
  }
  return roundTo2Decimals(sum)
}

/**
 * Campaign work still left after this month's logs, minus extras already
 * saved on later months. Allows negatives when later months are over-assigned.
 */
export function getUnplannedUnitsForLaterMonths(order, dailyLogs, monthKey) {
  const key = String(monthKey || '').slice(0, 7)
  const goal = resolveCampaignGoalUnits(order)
  const team = getTeamMonthProgress(order, dailyLogs || [], key)
  const row = Array.isArray(team.monthlyBreakdown)
    ? team.monthlyBreakdown.find((m) => String(m.monthKey) === key)
    : null
  const remainingAfter = row
    ? Number(row.remainingAfter) || 0
    : getCampaignRemainingUnits(order, dailyLogs || [], goal, team.monthlyBreakdown)
  return roundTo2Decimals(remainingAfter - sumMonthlyAgentGoalsAfterMonth(order, key))
}

/**
 * Units still free to assign: campaign leftover after logs, minus unused
 * assignment still sitting on agents this month.
 * 6 done of 10 with assignment already used → 4 left, not 6.
 */
export function getRemainingToAssignUnits(order, dailyLogs, monthKey, liveGoalsByAgent) {
  const goal = resolveCampaignGoalUnits(order)
  const remainingWork = getCampaignRemainingUnits(
    order,
    dailyLogs || [],
    goal,
    order?.monthlyBreakdown
  )
  const key = String(monthKey || '').slice(0, 7)
  const logs = dailyLogs || []
  const live = liveGoalsByAgent && typeof liveGoalsByAgent === 'object' ? liveGoalsByAgent : null
  const ids = assignedCallerIds(order)
  const agentIds = ids.length ? ids : Object.keys(live || {})
  let unused = 0
  for (const id of agentIds) {
    const aid = String(id)
    const assigned = live && Object.prototype.hasOwnProperty.call(live, aid)
      ? Number(live[aid]) || 0
      : getScaledAgentGoalForMonth(order, aid, logs, key)
    const done = key.length >= 7 ? sumOrderUnitsInMonth(order, logs, key, aid) : 0
    unused += Math.max(0, assigned - done)
  }
  return roundTo2Decimals(remainingWork - unused)
}
