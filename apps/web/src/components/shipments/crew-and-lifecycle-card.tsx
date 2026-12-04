'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CrewRole,
  SHIPMENT_STATUS_LABELS,
  ShipmentStatus as ShipmentStatusCode,
  UserRole,
  YARD_TYPE_LABELS,
  YardType,
  allowedManualTransitions,
  isShipmentCancellable,
  type Staff,
  type Page,
  type Shipment,
  type ShipmentStatus,
  type Truck,
  type Yard,
} from '@eztruckr/types';
import { Loader2, Paperclip } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ApiError, apiFetch, receiptContentUrl } from '@/lib/api-client';
import { formatDateTime } from '@/lib/format';
import { liquidationKeys } from '@/lib/liquidation-api';
import { assignCrew, assignTruck, shipmentKeys, transitionShipment } from '@/lib/shipment-api';
import { useCurrentUser } from '@/lib/use-current-user';
import { ReceiptField } from './receipt-field';

const UNASSIGNED = '__none__';

/**
 * Crew assignment and the status lifecycle.
 *
 * The role dropdowns are filtered by eligibility, but that filtering is a
 * convenience — the API re-checks it, along with the driver's licence, because
 * a dropdown is not a control. The transition buttons come from
 * `allowedManualTransitions`, the same table the server uses, so the UI cannot
 * offer a move the server will refuse.
 */
export function CrewAndLifecycleCard({ shipment }: { shipment: Shipment }) {
  const { user } = useCurrentUser();
  const queryClient = useQueryClient();
  const [driverId, setDriverId] = useState(shipment.driverId ?? UNASSIGNED);
  const [helperId, setHelperId] = useState(shipment.helperId ?? UNASSIGNED);
  const [truckId, setTruckId] = useState(shipment.truckId ?? UNASSIGNED);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  // The empty-container step being recorded, if its dialog is open.
  const [emptyStep, setEmptyStep] = useState<EmptyStep | null>(null);

  /**
   * Mirrors `CAN_WRITE_SHIPMENTS` and `ROLES_BY_TRANSITION` on the API, which
   * are what actually decide.
   *
   * THE DISPATCH MANAGER WAS MISSING FROM BOTH LISTS HERE, and the API had
   * allowed them all along — so the crew dropdowns, the truck picker and every
   * transition button were disabled for the one role whose entire job is
   * dispatch. A UI role list written out by hand next to a server one is how
   * that happens; these two are now spelled the same way round as the policy
   * they copy.
   */
  const canDispatch =
    user?.role === UserRole.ADMINISTRATOR || user?.role === UserRole.DISPATCH_MANAGER;
  const canComplete = user?.role === UserRole.ADMINISTRATOR || user?.role === UserRole.ACCOUNTING;

  useEffect(() => {
    setDriverId(shipment.driverId ?? UNASSIGNED);
    setHelperId(shipment.helperId ?? UNASSIGNED);
    setTruckId(shipment.truckId ?? UNASSIGNED);
  }, [shipment.driverId, shipment.helperId, shipment.truckId]);

  const crew = useQuery({
    queryKey: ['staff', 'assignable'],
    queryFn: () => apiFetch<Page<Staff>>('/staff?pageSize=200'),
  });

  const trucks = useQuery({
    queryKey: ['trucks', 'assignable'],
    queryFn: () => apiFetch<Page<Truck>>('/trucks?pageSize=200'),
  });

  const onError = (error: unknown) => {
    toast.error('That change was refused', {
      description: error instanceof ApiError ? error.displayMessage : String(error),
    });
  };

  /**
   * The liquidations go with it, because naming a helper OPENS ONE — their cash
   * account is created in the same write on the API. Invalidating only the
   * shipment would leave the card below still showing the accounts as they were
   * before the person it just created an account for existed on this trip.
   */
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: shipmentKeys.all });
    void queryClient.invalidateQueries({ queryKey: liquidationKeys.all });
  };

  const save = useMutation({
    mutationFn: () =>
      assignCrew(shipment.id, {
        driverId: driverId === UNASSIGNED ? null : driverId,
        helperId: helperId === UNASSIGNED ? null : helperId,
      }),
    onSuccess: () => {
      toast.success('Crew updated');
      void invalidate();
    },
    onError,
  });

  /**
   * Saved on its own, not with the crew.
   *
   * They are two decisions with two rules — the crew freeze when a commission
   * is paid, the truck only when the trip closes — so one Save button covering
   * both would have to disable itself on the stricter of the two and take a
   * legitimate truck correction down with it.
   */
  const saveTruck = useMutation({
    mutationFn: () => assignTruck(shipment.id, truckId === UNASSIGNED ? null : truckId),
    onSuccess: () => {
      toast.success('Truck updated');
      void invalidate();
    },
    onError,
  });

  const move = useMutation({
    mutationFn: ({
      to,
      yardId,
      eirReceiptId,
    }: {
      to: ShipmentStatus;
      yardId?: string;
      eirReceiptId?: string;
    }) => transitionShipment(shipment.id, to, { yardId, eirReceiptId }),
    onSuccess: (updated) => {
      toast.success(`Shipment is now ${SHIPMENT_STATUS_LABELS[updated.status].toLowerCase()}`);
      setEmptyStep(null);
      void invalidate();
    },
    onError,
  });

  const members = crew.data?.items ?? [];
  const drivers = members.filter((member) => member.eligibleRoles.includes(CrewRole.DRIVER));
  const helpers = members.filter((member) => member.eligibleRoles.includes(CrewRole.HELPER));
  // CANCELLED is offered on its own, behind a question, rather than as one more
  // "Mark …" button beside the forward steps: it is the way out of the
  // workflow, and a mis-click on it is final.
  const transitions = allowedManualTransitions(shipment.status).filter(
    (to) => to !== ShipmentStatusCode.CANCELLED,
  );
  const mayCancel = canDispatch && isShipmentCancellable(shipment.status);

  const mayDrive = (to: ShipmentStatus) =>
    to === ShipmentStatusCode.COMPLETED ? canComplete : canDispatch;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Crew, truck and progress</CardTitle>
        <CardDescription>
          A role belongs to the trip, not the person — the same crew member can drive one and help
          on another. Dispatch needs a driver and a truck.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5 text-sm">
        <div className="space-y-3">
          <CrewSlot
            id="driver"
            label="Driver"
            value={driverId}
            onChange={setDriverId}
            options={drivers}
            disabled={!canDispatch}
            note="Needs a current licence — checked server-side when assigned."
          />
          <CrewSlot
            id="helper"
            label="Helper"
            value={helperId}
            onChange={setHelperId}
            options={helpers}
            disabled={!canDispatch}
            note="Gets their own cash account on this trip, opened when you save. Removing them from the slot leaves it — it may already hold money."
          />
          {canDispatch ? (
            <Button size="sm" onClick={() => save.mutate()} disabled={save.isPending}>
              {save.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Save crew
            </Button>
          ) : null}
        </div>

        <div className="space-y-3 border-t pt-4">
          <div className="space-y-1">
            <Label htmlFor="truck" className="text-muted-foreground text-xs">
              Truck
            </Label>
            <Select value={truckId} onValueChange={setTruckId} disabled={!canDispatch}>
              <SelectTrigger id="truck">
                <SelectValue placeholder="No truck assigned" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={UNASSIGNED}>No truck</SelectItem>
                {(trucks.data?.items ?? []).map((truck) => (
                  <SelectItem key={truck.id} value={truck.id}>
                    {truck.plateNumber}
                    {truck.bodyType ? ` · ${truck.bodyType}` : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-muted-foreground text-xs">
              A truck feeds no commission, so unlike the crew it stays correctable until the trip
              closes — a roadside swap can be recorded after the fact.
            </p>
          </div>
          {canDispatch ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => saveTruck.mutate()}
              disabled={saveTruck.isPending}
            >
              {saveTruck.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Save truck
            </Button>
          ) : null}
        </div>

        <div className="space-y-2 border-t pt-4">
          <div className="flex items-center gap-2">
            <span className="text-muted-foreground">Status</span>
            <Badge>{SHIPMENT_STATUS_LABELS[shipment.status]}</Badge>
          </div>

          <dl className="text-muted-foreground grid grid-cols-2 gap-1 text-xs">
            {shipment.dispatchedAt ? (
              <>
                <dt>Dispatched</dt>
                <dd>{formatDateTime(shipment.dispatchedAt)}</dd>
              </>
            ) : null}
            {shipment.deliveredAt ? (
              <>
                <dt>Delivered</dt>
                <dd>{formatDateTime(shipment.deliveredAt)}</dd>
              </>
            ) : null}
            {shipment.emptyAtHoldingYardAt ? (
              <>
                <dt>Empty at holding yard</dt>
                <dd>
                  {shipment.emptyHoldingYardName ?? '—'} ·{' '}
                  {formatDateTime(shipment.emptyAtHoldingYardAt)}
                </dd>
              </>
            ) : null}
            {shipment.emptyReturnedAt ? (
              <>
                <dt>Empty returned</dt>
                <dd>
                  {shipment.emptyReturnYardName ?? '—'} · {formatDateTime(shipment.emptyReturnedAt)}
                </dd>
              </>
            ) : null}
            {shipment.eirReceiptId ? (
              <>
                <dt>EIR</dt>
                <dd>
                  <a
                    href={receiptContentUrl(shipment.eirReceiptId)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 underline underline-offset-2"
                  >
                    <Paperclip className="h-3 w-3" />
                    {shipment.eirFileName ?? 'View'}
                  </a>
                </dd>
              </>
            ) : null}
            {shipment.closedAt ? (
              <>
                <dt>Completed</dt>
                <dd>{formatDateTime(shipment.closedAt)}</dd>
              </>
            ) : null}
            {shipment.cancelledAt ? (
              <>
                <dt>Cancelled</dt>
                <dd>{formatDateTime(shipment.cancelledAt)}</dd>
              </>
            ) : null}
          </dl>

          {transitions.length === 0 ? (
            <p className="text-muted-foreground text-xs">No further step from here.</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {transitions.map((to) => (
                <Button
                  key={to}
                  size="sm"
                  variant="outline"
                  disabled={move.isPending || !mayDrive(to)}
                  onClick={() => (isEmptyStep(to) ? setEmptyStep(to) : move.mutate({ to }))}
                >
                  Mark {SHIPMENT_STATUS_LABELS[to].toLowerCase()}
                </Button>
              ))}
            </div>
          )}

          {transitions.includes(ShipmentStatusCode.EMPTY_AT_HOLDING_YARD) ? (
            <p className="text-muted-foreground text-xs">
              The holding yard is optional — mark the empty returned directly if it went straight
              back.
            </p>
          ) : null}

          {transitions.includes(ShipmentStatusCode.EMPTY_RETURNED) ? (
            <p className="text-muted-foreground text-xs">
              Recording the return needs the return yard and the Equipment Interchange Receipt
              (EIR).
            </p>
          ) : null}

          {transitions.includes(ShipmentStatusCode.COMPLETED) ? (
            <p className="text-muted-foreground text-xs">
              Completing needs every liquidation approved and commissions computed.
            </p>
          ) : null}

          {mayCancel ? (
            <div className="space-y-1 pt-2">
              <Button
                size="sm"
                variant="outline"
                className="text-destructive"
                disabled={move.isPending}
                onClick={() => setConfirmingCancel(true)}
              >
                Cancel shipment
              </Button>
              <p className="text-muted-foreground text-xs">
                For a trip called off before it is on the road. Refused while any charge, payment,
                cash release or request is recorded against it.
              </p>
            </div>
          ) : null}
        </div>

        <Dialog
          open={confirmingCancel}
          onOpenChange={(next) => !next && setConfirmingCancel(false)}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Cancel shipment {shipment.shipmentNumber}?</DialogTitle>
              <DialogDescription>
                The trip stays on record as cancelled, but it bills nothing, leaves the P&amp;L and
                can no longer be edited, dispatched or given cash. Its empty cash accounts are
                removed. A cancellation is final — if the trip comes back, book a new one.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirmingCancel(false)}>
                Keep shipment
              </Button>
              <Button
                variant="destructive"
                disabled={move.isPending}
                onClick={() => {
                  setConfirmingCancel(false);
                  move.mutate({ to: ShipmentStatusCode.CANCELLED });
                }}
              >
                {move.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                Cancel shipment
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {emptyStep !== null ? (
          <EmptyStepDialog
            step={emptyStep}
            shipmentNumber={shipment.shipmentNumber}
            pending={move.isPending}
            onCancel={() => setEmptyStep(null)}
            onConfirm={(yardId, eirReceiptId) =>
              move.mutate({ to: emptyStep, yardId, eirReceiptId: eirReceiptId ?? undefined })
            }
          />
        ) : null}
      </CardContent>
    </Card>
  );
}

type EmptyStep =
  typeof ShipmentStatusCode.EMPTY_AT_HOLDING_YARD | typeof ShipmentStatusCode.EMPTY_RETURNED;

function isEmptyStep(to: ShipmentStatus): to is EmptyStep {
  return (
    to === ShipmentStatusCode.EMPTY_AT_HOLDING_YARD || to === ShipmentStatusCode.EMPTY_RETURNED
  );
}

/**
 * Where the empty went: a yard for both steps, and the EIR for the return.
 *
 * The yard list is the active directory only — the API refuses a deactivated
 * yard for a new movement, so offering one would be offering a refusal. Both
 * fields are re-checked server-side; disabling Confirm is a courtesy.
 */
function EmptyStepDialog({
  step,
  shipmentNumber,
  pending,
  onCancel,
  onConfirm,
}: {
  step: EmptyStep;
  shipmentNumber: string;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (yardId: string, eirReceiptId: string | null) => void;
}) {
  const returning = step === ShipmentStatusCode.EMPTY_RETURNED;
  const yardType = returning ? YardType.EMPTY_RETURN : YardType.EMPTY_HOLDING;
  const noun = YARD_TYPE_LABELS[yardType].toLowerCase();

  const [yardId, setYardId] = useState('');
  const [eir, setEir] = useState<{ id: string | null; fileName: string | null }>({
    id: null,
    fileName: null,
  });

  const yards = useQuery({
    queryKey: ['yards', 'assignable', yardType],
    queryFn: () => apiFetch<Page<Yard>>(`/yards?pageSize=200&yardType=${yardType}`),
  });

  const ready = yardId !== '' && (!returning || eir.id !== null);

  return (
    <Dialog open onOpenChange={(next) => !next && onCancel()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {returning ? 'Empty returned' : 'Empty at holding yard'} · {shipmentNumber}
          </DialogTitle>
          <DialogDescription>
            {returning
              ? 'Record where the empty container went back, with the Equipment Interchange Receipt the return yard issued.'
              : 'Record the holding yard the empty container is parked at while it waits to be returned.'}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 text-sm">
          <div className="space-y-1">
            <Label htmlFor="empty-yard">{returning ? 'Return yard' : 'Holding yard'}</Label>
            <Select value={yardId} onValueChange={setYardId}>
              <SelectTrigger id="empty-yard">
                <SelectValue placeholder={`Choose a ${noun}`} />
              </SelectTrigger>
              <SelectContent>
                {(yards.data?.items ?? []).map((yard) => (
                  <SelectItem key={yard.id} value={yard.id}>
                    {yard.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {yards.data && yards.data.items.length === 0 ? (
              <p className="text-muted-foreground text-xs">No {noun}s yet — add one under Yards.</p>
            ) : null}
          </div>

          {returning ? (
            <div className="space-y-1">
              <Label>Equipment Interchange Receipt (EIR)</Label>
              <ReceiptField
                value={eir.id}
                fileName={eir.fileName}
                label="Upload EIR"
                onChange={(id, fileName) => setEir({ id, fileName })}
              />
              <p className="text-muted-foreground text-xs">Required. A photo or PDF.</p>
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            Back
          </Button>
          <Button disabled={!ready || pending} onClick={() => onConfirm(yardId, eir.id)}>
            {pending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            {returning ? 'Mark empty returned' : 'Mark at holding yard'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CrewSlot({
  id,
  label,
  value,
  onChange,
  options,
  disabled,
  note,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: Staff[];
  disabled: boolean;
  note?: string;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger id={id}>
          <SelectValue placeholder="Unassigned" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={UNASSIGNED}>Unassigned</SelectItem>
          {options.map((member) => (
            <SelectItem key={member.id} value={member.id}>
              {member.firstName} {member.lastName}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {note ? <p className="text-muted-foreground text-xs">{note}</p> : null}
    </div>
  );
}
