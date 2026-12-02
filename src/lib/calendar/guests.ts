import { getEmailAddress } from "../email/address";

/** Who an event save or delete mails: every guest, only the guests this save adds, or nobody. */
export type SendUpdates = "all" | "new" | "none";

const GUEST_ADDRESS = /^[^\s@<>",;:]+@[^\s@<>",;:]+\.[^\s@<>",;:]+$/;

/** Anything that is not a recognised mode means "all": what every save did before the choice existed. */
export function parseSendUpdates(value: unknown): SendUpdates {
	return value === "none" || value === "new" ? value : "all";
}

/** The bare address of a guest entry ("Ana <ana@x.com>" gives "ana@x.com"), or null when it is not a plain address. */
export function normalizeGuestAddress(entry: string): string | null {
	const address = getEmailAddress(entry).trim();
	return GUEST_ADDRESS.test(address) ? address : null;
}

/** Addresses compare without regard to case. */
export function guestKey(address: string): string {
	return address.toLowerCase();
}

/** Valid bare addresses in the order given, de-duplicated without regard to case. The first spelling is kept. */
export function normalizeGuests(entries: unknown): string[] {
	if (!Array.isArray(entries)) return [];
	const seen = new Set<string>();
	const result: string[] = [];
	for (const entry of entries) {
		const address = typeof entry === "string" ? normalizeGuestAddress(entry) : null;
		if (!address || seen.has(guestKey(address))) continue;
		seen.add(guestKey(address));
		result.push(address);
	}
	return result;
}

/** Reads the stored attendees column, which is JSON text. */
export function parseStoredGuests(value: string | null | undefined): string[] {
	try { return normalizeGuests(JSON.parse(value || "[]")); } catch { return []; }
}

/** Guests in `next` that were not in `previous`. */
export function addedGuests(previous: string[], next: string[]): string[] {
	const before = new Set(normalizeGuests(previous).map(guestKey));
	return normalizeGuests(next).filter((address) => !before.has(guestKey(address)));
}

/** Guests in `previous` that are not in `next`. */
export function removedGuests(previous: string[], next: string[]): string[] {
	const after = new Set(normalizeGuests(next).map(guestKey));
	return normalizeGuests(previous).filter((address) => !after.has(guestKey(address)));
}

/** The guests an invitation or update goes to for `mode`. A new event passes an empty `previous`, so "new" and "all" agree there. */
export function invitationRecipients(mode: SendUpdates, previous: string[], next: string[]): string[] {
	if (mode === "none") return [];
	return mode === "new" ? addedGuests(previous, next) : normalizeGuests(next);
}

/** Guests who are told the event is cancelled for them: those taken off it, when the save mails everyone. */
export function cancellationRecipients(mode: SendUpdates, previous: string[], next: string[]): string[] {
	return mode === "all" ? removedGuests(previous, next) : [];
}

/**
 * Whether "new guests only" is a different choice from "everyone": it is when some guests are not new, and also when
 * guests were taken off, because "everyone" tells them too.
 */
export function offersNewGuestsOnly(prompt: { created: boolean; deleting?: boolean; total: number; added: number; removed: number }): boolean {
	return !prompt.created && !prompt.deleting && prompt.added > 0 && (prompt.added < prompt.total || prompt.removed > 0);
}

export type SendPrompt = { created: boolean; total: number; added: number; removed: number };

/**
 * What to ask before a save: null when the save would email nobody anyway (no guests, or an edit that changes neither
 * the event's details nor who is invited), otherwise how many guests there are, how many are new and how many were
 * taken off. `previous` is empty for a new event.
 */
export function sendPrompt(input: { created: boolean; previous: string[]; next: string[]; detailsChanged: boolean }): SendPrompt | null {
	const next = normalizeGuests(input.next);
	const removed = input.created ? 0 : removedGuests(input.previous, next).length;
	// With no guests left there is still someone to tell when guests were just taken off.
	if (!next.length && removed === 0) return null;
	const added = addedGuests(input.previous, next).length;
	if (!input.created && !input.detailsChanged && added === 0 && removed === 0) return null;
	return { created: input.created, total: next.length, added, removed };
}
