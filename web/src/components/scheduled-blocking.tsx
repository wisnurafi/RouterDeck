"use client";

import { CalendarClock, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { Button, Card, CardHeader, cn, ConfirmDialog, Dialog, EmptyState, Field, Input, Notice, Skeleton, Switch } from "@/components/ui";
import { qk, useDevices, useNicknames, useRouterAction, useScheduledBlocks } from "@/lib/queries";
import type { ScheduledBlock, ScheduledBlockInput } from "@/lib/router/types";

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function describeDays(days: number[]): string {
  if (days.length === 7) return "Every day";
  return days.map((d) => DAY_LABELS[d]).join(", ");
}

interface Draft {
  id?: string;
  name: string;
  mac: string;
  enabled: boolean;
  days: number[];
  start: string;
  end: string;
}

const emptyDraft = (): Draft => ({ name: "", mac: "", enabled: true, days: [1, 2, 3, 4, 5], start: "22:00", end: "07:00" });

export function ScheduledBlockingCard() {
  const { data, isLoading, error } = useScheduledBlocks();
  const { data: devices } = useDevices();
  const names = useNicknames((s) => s.names);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ScheduledBlock | null>(null);

  const save = useRouterAction<Draft>(
    async (d, v) => {
      const input: ScheduledBlockInput = { name: v.name.trim(), mac: v.mac.trim(), enabled: v.enabled, days: v.days, start: v.start, end: v.end };
      if (v.id) await d.updateScheduledBlock!(v.id, input);
      else await d.addScheduledBlock!(input);
    },
    {
      invalidate: [qk.schedules],
      pending: (v) => `Saving schedule ${v.name.trim()}…`,
      success: (v) => `Schedule ${v.name.trim()} saved.`,
    },
  );
  const toggle = useRouterAction<ScheduledBlock>(
    (d, r) => d.updateScheduledBlock!(r.id, { name: r.name, mac: r.mac, enabled: !r.enabled, days: r.days, start: r.start, end: r.end }),
    {
      invalidate: [qk.schedules],
      pending: (r) => (r.enabled ? `Turning off ${r.name}…` : `Turning on ${r.name}…`),
      success: (r) => (r.enabled ? `${r.name} is off.` : `${r.name} is on.`),
    },
  );
  const remove = useRouterAction<ScheduledBlock>((d, r) => d.removeScheduledBlock!(r.id), {
    invalidate: [qk.schedules],
    pending: (r) => `Deleting ${r.name}…`,
    success: (r) => `${r.name} deleted.`,
  });

  const rules = data ?? [];
  const deviceLabel = (mac: string) => {
    const device = devices?.find((d) => d.mac === mac);
    return names[mac] ?? device?.hostname ?? mac;
  };
  const draftValid =
    !!draft &&
    draft.name.trim().length > 0 &&
    /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(draft.mac.trim()) &&
    draft.days.length > 0 &&
    draft.start !== draft.end;

  async function submitDraft() {
    if (!draft || !draftValid) return;
    try {
      await save.mutateAsync(draft);
      setDraft(null);
    } catch {}
  }

  return (
    <Card className="mt-5">
      <CardHeader
        icon={
          <div className="flex size-11 items-center justify-center rounded-2xl bg-amber-50 text-amber-600 dark:bg-amber-500/10 dark:text-amber-300">
            <CalendarClock className="size-5" />
          </div>
        }
        title="Scheduled blocks"
        description={isLoading ? "Checking…" : rules.length === 0 ? "No schedules yet" : `${rules.filter((r) => r.enabled).length} of ${rules.length} on`}
        action={
          <Button size="sm" onClick={() => setDraft(emptyDraft())}>
            <Plus className="size-4" /> Add schedule
          </Button>
        }
      />
      {error && (
        <div className="px-5 pt-4 sm:px-6">
          <Notice tone="red">{(error as Error).message}</Notice>
        </div>
      )}
      <div className="mt-5 border-t border-subtle">
        {isLoading ? (
          <div className="space-y-3 p-6">
            <Skeleton className="h-5 w-1/3" />
            <Skeleton className="h-5 w-1/4" />
          </div>
        ) : rules.length === 0 ? (
          <EmptyState
            icon={<CalendarClock className="size-5" />}
            title="No scheduled blocks"
            description="Pick a device and a time window, and the router cuts its internet access on those days."
          />
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {rules.map((r) => (
              <li key={r.id} className="flex items-center gap-3 px-5 py-3 sm:px-6">
                <div className="min-w-0 flex-1">
                  <p className={cn("truncate text-[14px] font-medium", !r.enabled && "text-muted")}>{r.name}</p>
                  <p className="truncate text-[12.5px] text-muted">
                    {deviceLabel(r.mac)} · {describeDays(r.days)} · {r.start}–{r.end}
                  </p>
                </div>
                <Switch
                  checked={r.enabled}
                  disabled={toggle.isPending}
                  onChange={() => toggle.mutate(r)}
                  label={`Schedule ${r.name}`}
                />
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Edit ${r.name}`}
                  onClick={() => setDraft({ id: r.id, name: r.name, mac: r.mac, enabled: r.enabled, days: r.days, start: r.start, end: r.end })}
                >
                  <Pencil className="size-4" />
                </Button>
                <Button variant="ghost" size="sm" aria-label={`Delete ${r.name}`} onClick={() => setConfirmDelete(r)}>
                  <Trash2 className="size-4" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <Dialog
        open={!!draft}
        onClose={() => setDraft(null)}
        title={draft?.id ? "Edit schedule" : "Add schedule"}
        description="The router blocks this device's internet access during the window."
        footer={
          <>
            <Button variant="secondary" onClick={() => setDraft(null)} disabled={save.isPending}>
              Cancel
            </Button>
            <Button onClick={submitDraft} disabled={!draftValid} loading={save.isPending}>
              Save schedule
            </Button>
          </>
        }
      >
        {draft && (
          <div className="space-y-4">
            <Field label="Name">
              <Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="e.g. Bedtime" maxLength={32} />
            </Field>
            <Field label="Device">
              <select
                value={devices?.some((d) => d.mac === draft.mac) ? draft.mac : ""}
                onChange={(e) => setDraft({ ...draft, mac: e.target.value })}
                className="h-11 w-full rounded-xl border border-subtle surface px-3 text-[14px]"
              >
                <option value="">Choose a device…</option>
                {(devices ?? []).map((d) => (
                  <option key={d.mac} value={d.mac}>
                    {names[d.mac] ?? d.hostname ?? d.mac}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="MAC address" hint="Filled in when you pick a device; editable for offline devices.">
              <Input
                value={draft.mac}
                onChange={(e) => setDraft({ ...draft, mac: e.target.value })}
                placeholder="aa:bb:cc:dd:ee:ff"
                inputMode="text"
                autoCapitalize="none"
                spellCheck={false}
                className="font-mono"
              />
            </Field>
            <Field label="Days">
              <div className="flex flex-wrap gap-1.5">
                {DAY_LABELS.map((label, day) => {
                  const on = draft.days.includes(day);
                  return (
                    <button
                      key={label}
                      type="button"
                      aria-pressed={on}
                      onClick={() =>
                        setDraft({ ...draft, days: on ? draft.days.filter((d) => d !== day) : [...draft.days, day].sort() })
                      }
                      className={cn(
                        "rounded-full border px-3 py-1.5 text-[13px] font-medium transition",
                        on ? "border-brand-600 bg-brand-600 text-white" : "border-subtle text-muted hover:text-[var(--text)]",
                      )}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="From">
                <Input type="time" value={draft.start} onChange={(e) => setDraft({ ...draft, start: e.target.value })} />
              </Field>
              <Field label="Until">
                <Input type="time" value={draft.end} onChange={(e) => setDraft({ ...draft, end: e.target.value })} />
              </Field>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-[14px] font-medium">Schedule on</span>
              <Switch checked={draft.enabled} onChange={(v) => setDraft({ ...draft, enabled: v })} label="Schedule on" />
            </div>
          </div>
        )}
      </Dialog>

      <ConfirmDialog
        open={!!confirmDelete}
        onClose={() => setConfirmDelete(null)}
        onConfirm={async () => {
          if (!confirmDelete) return;
          try {
            await remove.mutateAsync(confirmDelete);
          } catch {}
          setConfirmDelete(null);
        }}
        title={`Delete ${confirmDelete?.name ?? "schedule"}?`}
        description="The device will no longer be blocked on this schedule."
        confirmLabel="Delete"
        tone="danger"
        loading={remove.isPending}
      />
    </Card>
  );
}
