'use strict';
/**
 * LAYAN 2.0 — Character Lore Memory (CLM).
 *
 * Approved fictional details of Layan's character universe, kept strictly
 * separate from user memory and conversation history. New lore is never
 * auto-approved: it flows Conversation -> candidate detection -> existing
 * lore check -> conflict detection -> proposal -> OWNER approval -> store.
 * Ordinary users cannot permanently modify canonical lore via chat.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../db');
const logger = require('../logger');
const configLoader = require('../configLoader');
const security = require('../security');
const { config } = require('../config');

const STORE_PATH = process.env.LORE_STORE_PATH || path.join(config.dataDir, 'character-lore-store.json');

let store = null;

function defaultStore() {
  const seed = configLoader.get('character-lore') || {};
  return {
    version: seed.version || 1,
    character: seed.character || 'Layan',
    fictionalContext: true,
    facts: Array.isArray(seed.facts) ? seed.facts : [],
    history: [],
    updatedAt: new Date().toISOString(),
  };
}

function loadStore() {
  if (store) return store;
  try {
    if (fs.existsSync(STORE_PATH)) {
      store = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    } else {
      store = defaultStore();
      persistStore();
    }
  } catch (e) {
    logger.error('lore', `تعذر قراءة مخزن lore: ${e.message} — استخدام الافتراضي`);
    store = defaultStore();
  }
  return store;
}

function persistStore() {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const tmp = `${STORE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, STORE_PATH);
    try { fs.chmodSync(STORE_PATH, 0o600); } catch (e) { /* ignore */ }
  } catch (e) {
    logger.error('lore', `تعذر حفظ مخزن lore: ${e.message}`);
  }
}

function getApprovedFacts() {
  const data = loadStore();
  return (data.facts || []).filter((fact) => fact.status === 'approved');
}

function findFactById(id) {
  return (loadStore().facts || []).find((fact) => fact.id === id) || null;
}

function findConflicts(category, subject, value) {
  const facts = getApprovedFacts();
  return facts.filter((fact) => (
    (category && fact.category === category) ||
    (subject && fact.subject === subject) ||
    (value && String(fact.value || '').trim() === String(value || '').trim())
  ));
}

/**
 * Check a candidate lore fact against existing approved lore.
 * Returns { consistent, conflicts[] }.
 */
function consistencyCheck(candidate) {
  const cm = configLoader.get('character-memory') || {};
  if (!cm.consistencyCheckEnabled) return { consistent: true, conflicts: [] };
  const conflicts = findConflicts(candidate.category, candidate.subject, candidate.value)
    .filter((fact) => String(fact.value) !== String(candidate.value) || fact.name !== candidate.name);
  return { consistent: conflicts.length === 0, conflicts };
}

/**
 * Create a proposal. Never auto-approved: allowAutomaticCreation must be
 * false in config/character-memory.json; even then the proposal stays pending
 * until an owner approves it through decideProposal (server-side only).
 */
function propose(candidate, proposedBy = null) {
  const cm = configLoader.get('character-memory') || {};
  if (cm.requireOwnerApproval === true && proposedBy == null) {
    // system-internal proposals still require an owner decision step
  }
  if (cm.allowAutomaticCreation === true) {
    logger.warn('lore', 'allowAutomaticCreation=true — غير مستحسن، يجب أن تبقى false');
  }
  const check = consistencyCheck(candidate);
  const proposal = db.createLoreProposal({
    category: candidate.category || 'general',
    subject: candidate.subject || null,
    value: candidate.value,
    name: candidate.name || null,
    proposedBy,
    notes: check.consistent ? 'no conflict' : `conflicts: ${check.conflicts.map((f) => f.id).join(',')}`,
  });
  logger.info('lore', `اقتراح lore جديد ${proposal.proposal_id} (${check.consistent ? 'بلا تعارض' : 'مع تعارض'})`);
  return { proposal, consistency: check };
}

/**
 * Owner-only approval. The caller must have already verified server-side
 * authorization (security.isAdmin). Adds the fact to the persistent store and
 * records the decision; previous versions are kept in history.
 */
function approveProposal(proposalId, ownerId) {
  const proposal = db.getLoreProposal(proposalId);
  if (!proposal) return null;
  if (proposal.status !== 'pending') return proposal;
  const data = loadStore();
  const fact = {
    id: `lore_${crypto.randomBytes(4).toString('hex')}`,
    category: proposal.category,
    subject: proposal.subject,
    value: proposal.value,
    name: proposal.name,
    status: 'approved',
    visibility: 'character_context',
    approvedBy: Number(ownerId),
    approvedAt: new Date().toISOString(),
  };
  data.history.push({ ...fact, previousVersionOf: null, archivedAt: null, action: 'approved' });
  data.facts.push(fact);
  data.updatedAt = new Date().toISOString();
  store = data;
  persistStore();
  db.decideLoreProposal(proposalId, 'approved', ownerId);
  db.audit(ownerId, 'lore.approve', `proposal=${proposalId}; fact=${fact.id}`);
  return { proposal: db.getLoreProposal(proposalId), fact };
}

function rejectProposal(proposalId, ownerId, reason = null) {
  db.decideLoreProposal(proposalId, 'rejected', ownerId, reason);
  db.audit(ownerId, 'lore.reject', `proposal=${proposalId}${reason ? `; reason=${reason}` : ''}`);
  return db.getLoreProposal(proposalId);
}

/** Restore a previous version of a fact when practical (keeps history). */
function archiveFact(factId, ownerId) {
  const data = loadStore();
  const index = (data.facts || []).findIndex((fact) => fact.id === factId);
  if (index === -1) return false;
  const [removed] = data.facts.splice(index, 1);
  data.history.push({ ...removed, archivedAt: new Date().toISOString(), action: 'archived' });
  data.updatedAt = new Date().toISOString();
  store = data;
  persistStore();
  db.audit(ownerId, 'lore.archive', `fact=${factId}`);
  return true;
}

/** Render approved lore as an untrusted-data block for the prompt builder. */
function loreBlockForPrompt() {
  const facts = getApprovedFacts();
  if (!facts.length) return '';
  const cm = configLoader.get('character-memory') || {};
  if (cm.separateFromUserMemory === false) return '';
  return security.untrustedBlock('CHARACTER_LORE', {
    fictionalContext: true,
    note: 'جميعها تفاصيل خيالية معتمدة لشخصية ليان، وليست وقائع عن واقع أو تجارب حقيقية',
    facts: facts.map((fact) => ({ id: fact.id, category: fact.category, value: fact.value, name: fact.name ?? null })),
  });
}

module.exports = {
  loadStore, getApprovedFacts, findFactById, consistencyCheck, propose,
  approveProposal, rejectProposal, archiveFact, loreBlockForPrompt, STORE_PATH,
};
