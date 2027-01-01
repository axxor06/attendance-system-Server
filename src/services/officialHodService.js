import { Conversation, Message, Notification, RefreshSession, User } from '../models/index.js';
import { ROLES, roleValues } from '../config/constants.js';

/**
 * The single official HOD.
 *
 * This product has ONE Head of Department who administers the institution and is the one
 * person students and faculty message. The identity is explicit and deterministic:
 *
 *   1. designated  an active HOD carrying `isOfficialHod: true` (at most one can: unique index).
 *   2. sole-active no designation, but exactly ONE active HOD exists: that account is official.
 *   3. none        anything else (several active HODs and no designation; the designated HOD is
 *                  inactive; no HOD at all). The system FAILS CLOSED: nobody is treated as the
 *                  official HOD until an administrator designates one with
 *                  `npm run hod:designate` (see docs/V33_RELEASE_NOTES.md).
 *
 * There is deliberately no "oldest account wins" fallback: that guess is what let two HODs exist
 * with different powers and made conversations readable but not answerable.
 */

const hodRoles = () => roleValues(ROLES.SUPER_ADMIN);

/** Every HOD-role account, active or not (there are only ever a handful). */
async function loadHodAccounts() {
  return User.find({ role: { $in: hodRoles() } })
    .select('_id name email employeeId isActive isOfficialHod createdAt lastLoginAt')
    .sort({ createdAt: 1, _id: 1 })
    .lean();
}

export function resolveOfficialHod(hods) {
  const active = hods.filter((hod) => hod.isActive);
  const designated = hods.find((hod) => hod.isOfficialHod);
  if (designated) {
    return designated.isActive
      ? { official: designated, source: 'designated', activeCount: active.length }
      : { official: null, source: 'designated-inactive', activeCount: active.length };
  }
  if (active.length === 1) return { official: active[0], source: 'sole-active', activeCount: 1 };
  return { official: null, source: active.length ? 'ambiguous' : 'none', activeCount: active.length };
}

export async function getOfficialHodState() {
  const hods = await loadHodAccounts();
  return { hods, ...resolveOfficialHod(hods) };
}

export async function getOfficialHod() {
  return (await getOfficialHodState()).official;
}

export async function getOfficialHodId() {
  const official = await getOfficialHod();
  return official ? String(official._id) : null;
}

export async function isOfficialHodId(userId) {
  const id = await getOfficialHodId();
  return Boolean(id) && String(userId) === id;
}

/**
 * Ids of every HOD-role account that is NOT the official HOD (inactive former HODs included).
 * A conversation that involves any of them is unavailable to everyone: hidden from lists,
 * unreadable, not answerable. The data itself is never touched, so designating a different
 * official HOD later makes the history visible again.
 */
export async function getNonOfficialHodIds() {
  const { hods, official } = await getOfficialHodState();
  return hods.filter((hod) => !official || String(hod._id) !== String(official._id)).map((hod) => String(hod._id));
}

/**
 * Database-level backstop: at most one ACTIVE HOD can exist. It can only be created once the data is
 * clean, because MongoDB cannot build a unique index over existing duplicates, so this is skipped
 * (and reported) while several active HODs remain. Idempotent.
 */
export async function ensureUniqueActiveHodIndex() {
  const { activeCount } = await getOfficialHodState();
  if (activeCount > 1) return { created: false, reason: 'multiple-active-hods', activeCount };
  await User.collection.createIndex(
    { role: 1 },
    { name: 'unique_active_hod', unique: true, partialFilterExpression: { role: ROLES.SUPER_ADMIN, isActive: true } },
  );
  return { created: true, activeCount };
}

/** Startup report. Never throws (a failure here must not take the API down) and never changes data. */
export async function auditHodConfiguration(log = console) {
  try {
    const state = await getOfficialHodState();
    const label = (hod) => `${hod._id}${hod.employeeId ? ` (employee id ${hod.employeeId})` : ''}${hod.isActive ? '' : ' [inactive]'}`;
    if (state.source === 'designated' || state.source === 'sole-active') {
      log.info?.(`[HOD] Official HOD: ${label(state.official)} (${state.source}).`);
    } else {
      log.warn?.(`[HOD] No official HOD can be determined (${state.source}; ${state.activeCount} active HOD account(s)): ${state.hods.map(label).join(', ') || 'none'}. Messaging with the HOD is disabled until one is designated: run \`npm run hod:inspect\`, then \`npm run hod:designate -- --email <address> --apply\`.`);
    }
    const index = await ensureUniqueActiveHodIndex();
    if (!index.created) log.warn?.(`[HOD] ${state.activeCount} active HOD accounts exist, so the unique active-HOD index was not created. Resolve with \`npm run hod:designate\`.`);
    return state;
  } catch (error) {
    log.warn?.(`[HOD] Configuration audit skipped: ${error.message}`);
    return null;
  }
}

// ----- Operator tooling (npm run hod:inspect / hod:designate; also unit-testable) -----

/** Read-only: every HOD account with how much conversation history is attached to it. */
export async function inspectHodAccounts() {
  const state = await getOfficialHodState();
  const accounts = await Promise.all(state.hods.map(async (hod) => {
    const [conversations, messagesSent] = await Promise.all([
      Conversation.countDocuments({ participants: hod._id }),
      Message.countDocuments({ sender: hod._id }),
    ]);
    return { ...hod, conversations, messagesSent, isOfficial: Boolean(state.official) && String(state.official._id) === String(hod._id) };
  }));
  return { source: state.source, activeCount: state.activeCount, official: state.official, accounts };
}

/**
 * Designates the official HOD. Dry run unless `apply` is true. Non-destructive by default: it only
 * moves the `isOfficialHod` flag. Other HOD accounts stay active (they lose messaging authority and
 * their conversations become unavailable, not deleted) unless `deactivateOthers` AND
 * `confirmDeactivate` are both set, which deactivates them and revokes their sessions. No
 * accounts, conversations, messages, attendance or audit records are ever deleted or merged.
 */
export async function designateOfficialHod({ email, apply = false, deactivateOthers = false, confirmDeactivate = false } = {}) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) throw new Error('An --email for the HOD to designate is required.');
  if (deactivateOthers && !confirmDeactivate) throw new Error('--deactivate-others also requires --confirm-deactivate.');

  const hods = await loadHodAccounts();
  const target = await User.findOne({ email: normalized, role: { $in: hodRoles() } }).select('_id name email employeeId isActive isOfficialHod').lean();
  if (!target) throw new Error(`No HOD account with that email exists. HOD accounts: ${hods.map((hod) => `${hod.email || hod._id}`).join(', ') || 'none'}.`);
  if (!target.isActive) throw new Error('That HOD account is inactive. Reactivate it deliberately first; this tool will not silently reactivate accounts.');

  const others = hods.filter((hod) => String(hod._id) !== String(target._id));
  const otherIds = others.map((hod) => hod._id);
  const affectedConversationIds = otherIds.length ? await Conversation.distinct('_id', { participants: { $in: otherIds } }) : [];
  const unreadNotificationFilter = { type: 'message', isRead: false, 'meta.conversationId': { $in: affectedConversationIds } };
  const notificationsToClear = affectedConversationIds.length ? await Notification.countDocuments(unreadNotificationFilter) : 0;
  const stillActiveAfter = others.filter((hod) => hod.isActive && !deactivateOthers).length + 1;

  const plan = {
    target: { _id: String(target._id), name: target.name, email: target.email, employeeId: target.employeeId || null },
    otherHods: others.map((hod) => ({ _id: String(hod._id), email: hod.email, isActive: hod.isActive, willBeDeactivated: Boolean(hod.isActive && deactivateOthers) })),
    conversationsMadeUnavailable: affectedConversationIds.length,
    unreadNotificationsToMarkRead: notificationsToClear,
    uniqueActiveHodIndexWillBeCreated: stillActiveAfter <= 1,
    applied: false,
  };
  if (!apply) return plan;

  await User.updateMany({ isOfficialHod: true, _id: { $ne: target._id } }, { $set: { isOfficialHod: false } });
  await User.updateOne({ _id: target._id }, { $set: { isOfficialHod: true } });
  if (deactivateOthers && otherIds.length) {
    await User.updateMany({ _id: { $in: otherIds }, role: { $in: hodRoles() } }, { $set: { isActive: false }, $inc: { tokenVersion: 1 } });
    await RefreshSession.updateMany({ user: { $in: otherIds }, revokedAt: null }, { $set: { revokedAt: new Date() } });
  }
  if (notificationsToClear) await Notification.updateMany(unreadNotificationFilter, { $set: { isRead: true } });
  const index = await ensureUniqueActiveHodIndex();
  return { ...plan, applied: true, uniqueActiveHodIndex: index };
}
