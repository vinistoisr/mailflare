"use client";

import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { Check, X } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { RecipientSuggestions } from "@/components/compose/recipient-suggestions";
import type { ContactSuggestion } from "@/components/compose/recipient-suggestions-types";
import { fetchContactSuggestions, filterContactSuggestions } from "@/components/compose/recipient-suggestions-utils";
import { guestKey, normalizeGuestAddress } from "@/lib/calendar/guests";
import { splitEmailAddressList } from "@/lib/email/address";
import { IconButton, Input } from "@/design-system";
import { cn } from "@/lib/utils";

const SUGGESTIONS_DEBOUNCE_MS = 180;

type GuestInputProps = {
	id: string;
	value: string[];
	onChange: (next: string[]) => void;
	placeholder: string;
	label: string;
	/** Enables contact suggestions while typing, from this mailbox owner's contacts. */
	mailboxId?: string;
	disabled?: boolean;
};

/** A typed or pasted list as chip entries. An entry that is not an address stays as typed, so it shows red and can be fixed. */
function entriesFrom(raw: string, existing: string[]): string[] {
	const taken = new Set(existing.map((entry) => guestKey(normalizeGuestAddress(entry) ?? entry.trim())));
	const entries: string[] = [];
	for (const part of splitEmailAddressList(raw)) {
		const typed = part.trim();
		if (!typed) continue;
		const entry = normalizeGuestAddress(typed) ?? typed;
		if (taken.has(guestKey(entry))) continue;
		taken.add(guestKey(entry));
		entries.push(entry);
	}
	return entries;
}

/**
 * The guest list of an event: each address is a green chip, one that is not an address is red (the page will not save
 * until it is fixed or removed). A comma, semicolon, Enter, Tab or leaving the field turns what was typed into a chip;
 * Backspace on an empty field takes the last chip back for editing. With a mailboxId, matching contacts are suggested.
 */
export function GuestInput({ id, value, onChange, placeholder, label, mailboxId, disabled }: GuestInputProps) {
	const { t } = useLanguage();
	const [draft, setDraft] = useState("");
	const inputRef = useRef<HTMLInputElement | null>(null);
	const [suggestions, setSuggestions] = useState<ContactSuggestion[]>([]);
	const [open, setOpen] = useState(false);
	const [active, setActive] = useState(-1);
	const requestRef = useRef(0);

	const visible = open ? filterContactSuggestions(suggestions, value) : [];
	const activeSuggestion = active >= 0 ? visible[active] : undefined;

	useEffect(() => {
		const query = draft.trim();
		if (!mailboxId || disabled || !query) return;
		const request = ++requestRef.current;
		const timer = setTimeout(() => {
			fetchContactSuggestions(mailboxId, query)
				.then((list) => {
					if (requestRef.current !== request) return;
					setSuggestions(list);
					setOpen(list.length > 0);
					setActive(-1);
				})
				.catch(() => { /* Suggestions are a convenience; a failed lookup shows none. */ });
		}, SUGGESTIONS_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [draft, disabled, mailboxId]);

	function closeSuggestions() {
		requestRef.current++; // a lookup still in flight must not reopen the list
		setOpen(false);
		setActive(-1);
	}

	function commit(raw = draft) {
		const entries = entriesFrom(raw, value);
		if (entries.length) onChange([...value, ...entries]);
		setDraft("");
		closeSuggestions();
	}

	function pick(suggestion: ContactSuggestion) {
		const address = normalizeGuestAddress(suggestion.email);
		if (address && !value.some((entry) => guestKey(entry) === guestKey(address))) onChange([...value, address]);
		setDraft("");
		closeSuggestions();
		inputRef.current?.focus();
	}

	function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
		// A key that confirms an input-method composition must not also commit the text.
		if (event.nativeEvent.isComposing) return;
		if (open && visible.length > 0) {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				const step = event.key === "ArrowDown" ? 1 : -1;
				setActive((current) => (current + step + visible.length) % visible.length);
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				closeSuggestions();
				return;
			}
			if ((event.key === "Enter" || event.key === "Tab") && activeSuggestion) {
				event.preventDefault();
				pick(activeSuggestion);
				return;
			}
		}
		if (event.key === "," || event.key === ";" || event.key === "Enter" || (event.key === "Tab" && draft.trim())) {
			if (event.key !== "Tab") event.preventDefault();
			commit();
			return;
		}
		if (event.key === "Backspace" && !draft && value.length > 0) {
			event.preventDefault();
			const last = value[value.length - 1];
			onChange(value.slice(0, -1));
			setDraft(last);
		}
	}

	return (
		<div className="relative flex min-h-9 min-w-0 flex-wrap items-center gap-1.5 rounded-md border border-transparent px-2 py-1 hover:bg-surface/60 focus-within:border-primary focus-within:bg-surface focus-within:shadow-sm" onClick={() => inputRef.current?.focus()}>
			{value.map((entry) => {
				const valid = normalizeGuestAddress(entry) !== null;
				return (
					<span
						key={entry}
						title={valid ? entry : t("calendar.guestInvalid", { address: entry })}
						className={cn("inline-flex max-w-full items-center gap-1 rounded-full border py-0.5 pl-2.5 pr-1 text-xs", valid ? "border-success-line bg-success-tint text-fg-body" : "border-danger-line bg-danger-tint text-danger-strong")}
					>
						{valid && <Check aria-hidden="true" className="h-3 w-3 shrink-0 text-success-accent" />}
						<span className="truncate">{entry}</span>
						{!disabled && (
							<IconButton
								aria-label={t("recipient.remove", { address: entry })}
								className="p-0.5"
								onClick={(event) => {
									event.stopPropagation();
									onChange(value.filter((item) => item !== entry));
								}}
							>
								<X className="h-3 w-3" />
							</IconButton>
						)}
					</span>
				);
			})}
			<Input
				ref={inputRef}
				id={id}
				value={draft}
				onChange={(event) => {
					// A pasted list splits straight away instead of waiting for a comma.
					if (/[,;]/.test(event.target.value) && event.target.value.length - draft.length > 1) {
						commit(event.target.value);
						return;
					}
					setDraft(event.target.value);
					if (!event.target.value.trim()) closeSuggestions();
				}}
				onKeyDown={onKeyDown}
				onBlur={() => commit()}
				type="text"
				autoComplete="off"
				spellCheck={false}
				disabled={disabled}
				placeholder={value.length === 0 ? placeholder : undefined}
				aria-label={label}
				role="combobox"
				aria-expanded={open && visible.length > 0}
				aria-controls={open && visible.length > 0 ? `${id}-suggestions` : undefined}
				aria-activedescendant={activeSuggestion ? `${id}-suggestion-${active}` : undefined}
				aria-autocomplete="list"
				className="h-7 min-w-32 flex-1 border-0 bg-transparent p-0 shadow-none focus-visible:ring-0"
			/>
			{mailboxId && visible.length > 0 && (
				<RecipientSuggestions id={id} mailboxId={mailboxId} suggestions={visible} activeIndex={active} onPick={pick} onHover={setActive} />
			)}
		</div>
	);
}
