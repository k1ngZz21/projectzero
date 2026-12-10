// Message Context Card: LinkUp's original feature.
// A small structured label attached to a message so recipients can see at a glance
// whether it is a Question, Announcement, Reminder or Important notice.
import { ApiError } from './http.js';

export const CARD_CATEGORIES = ['question', 'announcement', 'reminder', 'important'];
export const CARD_PRIORITIES = ['low', 'normal', 'high', 'urgent'];

/** Returns a normalized card object, or null when no card was given. Throws 422 when invalid. */
export function normalizeContextCard(card) {
  if (card === undefined || card === null) return null;
  if (typeof card !== 'object' || Array.isArray(card)) {
    throw new ApiError(422, 'VALIDATION_FAILED', 'contextCard must be an object', { contextCard: 'must be an object' });
  }
  const errors = {};
  const category = String(card.category || '').toLowerCase();
  const priority = String(card.priority || 'normal').toLowerCase();
  const description = typeof card.description === 'string' ? card.description.trim() : '';
  let expiresAt = null;
  if (!CARD_CATEGORIES.includes(category)) errors['contextCard.category'] = `must be one of: ${CARD_CATEGORIES.join(', ')}`;
  if (!CARD_PRIORITIES.includes(priority)) errors['contextCard.priority'] = `must be one of: ${CARD_PRIORITIES.join(', ')}`;
  if (description.length > 140) errors['contextCard.description'] = 'must be at most 140 characters';
  if (card.expiresAt) {
    const d = new Date(card.expiresAt);
    if (Number.isNaN(d.getTime())) errors['contextCard.expiresAt'] = 'must be a valid date';
    else if (d.getTime() < Date.now() - 60_000) errors['contextCard.expiresAt'] = 'must be in the future';
    else expiresAt = d;
  }
  if (Object.keys(errors).length) throw new ApiError(422, 'VALIDATION_FAILED', 'Context card is invalid', errors);
  return { category, priority, description: description || null, expiresAt };
}
