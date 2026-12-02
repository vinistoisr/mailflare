"use client";

import { useLanguage } from "@/components/language-provider";
import { offersNewGuestsOnly, type SendUpdates } from "@/lib/calendar/guests";
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, zLayer } from "@/design-system";
import { cn } from "@/lib/utils";

export type SendUpdatesRequest = {
	/** True when the event is being created: every guest is new, so there is no "new guests only" choice. */
	created: boolean;
	/** Guests that will be on the event after the save. */
	total: number;
	/** Guests this save adds. */
	added: number;
	/** Guests this save takes off the event. */
	removed: number;
	/** True when the event is being deleted: the choice is between notifying every guest and notifying nobody. */
	deleting?: boolean;
};

type SendUpdatesDialogProps = {
	request: SendUpdatesRequest | null;
	/** The chosen mode, or null for "back": the save or delete does not happen. */
	onChoose: (choice: SendUpdates | null) => void;
};

/**
 * Asked when a save or delete would email guests: everyone, only the guests this save adds, or nobody. With everyone
 * chosen, guests taken off the event are told it is cancelled for them. The event is saved either way.
 */
export function SendUpdatesDialog({ request, onChoose }: SendUpdatesDialogProps) {
	const { t } = useLanguage();
	if (!request) return null;
	const { created, deleting = false, total, added, removed } = request;
	const title = deleting ? t("calendar.sendUpdates.titleCancel") : created ? t("calendar.sendUpdates.titleInvite") : t("calendar.sendUpdates.titleUpdate");
	const body = deleting ? t("calendar.sendUpdates.bodyCancel") : created ? t("calendar.sendUpdates.bodyInvite") : t("calendar.sendUpdates.bodyUpdate");
	const showNew = offersNewGuestsOnly(request);
	// With no guests left, "everyone" is only the guests who were taken off.
	const sendAll = deleting
		? t("calendar.sendUpdates.cancelAll", { count: total })
		: created ? t("calendar.sendUpdates.invite", { count: total })
			: total === 0 ? t("calendar.sendUpdates.cancelRemoved", { count: removed }) : t("calendar.sendUpdates.all", { count: total });
	return (
		<Dialog open onOpenChange={(open) => { if (!open) onChoose(null); }}>
			<DialogContent showCloseButton={false} className={cn("max-w-md", zLayer.confirm)} overlayClassName={zLayer.confirm}>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>{body}</DialogDescription>
					{removed > 0 && !deleting && <DialogDescription>{t("calendar.sendUpdates.bodyRemoved", { count: removed })}</DialogDescription>}
				</DialogHeader>
				<div className="flex flex-col gap-2">
					<Button onClick={() => onChoose("all")}>{sendAll}</Button>
					{showNew && <Button variant="secondary" onClick={() => onChoose("new")}>{t("calendar.sendUpdates.new", { count: added })}</Button>}
					<Button variant="outline" onClick={() => onChoose("none")}>{deleting ? t("calendar.sendUpdates.cancelNone") : t("calendar.sendUpdates.none")}</Button>
					<Button variant="ghost" onClick={() => onChoose(null)}>{t("calendar.sendUpdates.back")}</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
