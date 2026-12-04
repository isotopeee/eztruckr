import { ShipmentStatus, UserRole } from '@eztruckr/types';

/**
 * Who may do what, declared once.
 *
 * Spelling these out here rather than repeating role lists across controllers
 * means a policy change is one edit, and — more usefully — that the policy is
 * readable as a whole. Scattered `@Roles(1, 2)` calls are individually
 * obvious and collectively impossible to audit.
 *
 * Roles are a membership test, never a ranking: MANAGEMENT appears in the read
 * bundles and in none of the write ones, which is the point of the job, not a
 * lower rung.
 */

/** Everyone with a desk. Master data has to be readable to be selectable. */
export const CAN_READ_MASTER_DATA = [
  UserRole.ADMINISTRATOR,
  UserRole.ACCOUNTING,
  UserRole.MANAGEMENT,
  UserRole.DISPATCH_MANAGER,
  UserRole.DISPATCHER,
] as const;

/**
 * The two reference lists a CREW session needs to file a liquidation, and
 * nothing else.
 *
 * A crew member picks an expense category and a payee for every line they
 * claim. Both endpoints sat behind `CAN_READ_MASTER_DATA`, which deliberately
 * excludes CREW — so the pickers came back empty and the crew portal could not
 * record an expense at all. It looked like a disabled dropdown; it was a 403.
 *
 * Widening `CAN_READ_MASTER_DATA` would have fixed it by also handing crew the
 * truck list, the client list, the broker list and every colleague's staff
 * record. This bundle is the narrow answer: exactly the two lists the form
 * needs, still read-only, and named so that adding a third is a decision.
 */
export const CAN_READ_LIQUIDATION_REFERENCE_DATA = [
  ...CAN_READ_MASTER_DATA,
  UserRole.CREW,
] as const;

/**
 * The fleet and the counterparty directories: trucks, clients, brokers.
 *
 * The dispatch manager keeps these; the DISPATCHER reads them and edits none.
 * Adding a client is how a duplicate client appears, and the broker directory
 * carries the default cut that seeds a rate chain.
 *
 * Reading is untouched and stays `CAN_READ_MASTER_DATA`, because every one of
 * these is a picker somewhere.
 */
export const CAN_WRITE_OPERATIONAL_MASTER_DATA = [
  UserRole.ADMINISTRATOR,
  UserRole.DISPATCH_MANAGER,
] as const;

/**
 * Routes: the same hands as the directories above.
 *
 * A separate constant because routes were once kept by a role that kept none
 * of the others (OPERATIONS, retired). It is an alias now; a role that should
 * keep routes and nothing else is added here rather than to the list above.
 */
export const CAN_WRITE_ROUTES = CAN_WRITE_OPERATIONAL_MASTER_DATA;

/**
 * The yard directory, every type: kept by dispatch like routes,
 * because the person recording where the empty went is the one who learns a
 * yard is new. An alias for the same reason as `CAN_WRITE_ROUTES`.
 */
export const CAN_WRITE_YARDS = CAN_WRITE_OPERATIONAL_MASTER_DATA;

/**
 * The staff directory: the administrator alone.
 *
 * NARROWER THAN EVERYTHING ELSE, because this table decides two things no
 * other master data does. `eligibleRoles` says who may be handed a trip's cash
 * — so anyone who could edit it could make themselves a custodian — and a
 * `staff` row is what a login is linked to, which is how a session resolves to
 * a person. Dispatch reads it constantly, to fill a driver slot; neither the
 * dispatcher nor their manager writes to it.
 */
export const CAN_WRITE_STAFF = [UserRole.ADMINISTRATOR] as const;

/**
 * Expense categories and commission rules decide how money is classified and
 * what crew are paid, so they belong to accounting rather than dispatch.
 */
export const CAN_WRITE_FINANCIAL_MASTER_DATA = [
  UserRole.ADMINISTRATOR,
  UserRole.ACCOUNTING,
] as const;

/**
 * Payees, which fit neither bundle above and so get their own.
 *
 * Dispatch must be able to add one mid-task: a driver fuels at a station
 * nobody has recorded before, and whoever types that liquidation line cannot
 * be sent to find an accountant first — a directory you may not extend while
 * using it gets worked around with a blank field. Accounting must be able to
 * edit one because the address and TIN are what a voucher and a BIR form are
 * built from, and those are not dispatch's to get right.
 *
 * THE DISPATCH HALF IS THE MANAGER, NOT THE DISPATCHER, which is a narrowing
 * and does cost something: a dispatcher typing their own liquidation against a
 * station nobody has recorded has to ask for it. That was the deliberate call —
 * a payee is who money is disbursed to, and the person claiming the expense
 * should not also be the person who invented the recipient. Management stays
 * out: they record no disbursement at all.
 */
export const CAN_WRITE_PAYEES = [
  UserRole.ADMINISTRATOR,
  UserRole.ACCOUNTING,
  UserRole.DISPATCH_MANAGER,
] as const;

/** Creating logins and assigning roles is the administrator's alone. */
export const CAN_ADMINISTER = [UserRole.ADMINISTRATOR] as const;

/**
 * Shipments. Reading is open to every office role, because a trip is the unit
 * everyone's job is organised around.
 */
export const CAN_READ_SHIPMENTS = [
  UserRole.ADMINISTRATOR,
  UserRole.ACCOUNTING,
  UserRole.MANAGEMENT,
  UserRole.DISPATCH_MANAGER,
  UserRole.DISPATCHER,
] as const;

/**
 * A trip's cash: its liquidations, the allowances released against it, the
 * requests for more, and the settlement of the variance.
 *
 * `CAN_READ_SHIPMENTS` less the DISPATCHER, who sees every trip but only their
 * own float on it. They reach their own account through
 * `CAN_SUBMIT_LIQUIDATION`, which every one of these routes also admits, and
 * `ShipmentAccessService` confines them to it — see `seesOnlyOwnFloat`.
 */
export const CAN_READ_TRIP_CASH = [
  UserRole.ADMINISTRATOR,
  UserRole.ACCOUNTING,
  UserRole.MANAGEMENT,
  UserRole.DISPATCH_MANAGER,
] as const;

/**
 * What a trip made and how the crew's base was cut from it: gross profit and
 * the gas deduction. The same list as `CAN_READ_TRIP_CASH`, kept separate
 * because the two have no reason to move together.
 *
 * THE COMMISSION BASE ON THE SHIPMENT ITSELF is the same rule, applied by
 * redaction in `ShipmentsController` — those figures ride on the trip record
 * every reader fetches, so no route list can withhold them.
 */
export const CAN_READ_TRIP_MARGIN = [
  UserRole.ADMINISTRATOR,
  UserRole.ACCOUNTING,
  UserRole.MANAGEMENT,
  UserRole.DISPATCH_MANAGER,
] as const;

/**
 * Booking a trip, assigning crew, dispatching: the dispatch manager's job.
 *
 * THE DISPATCHER IS NOT HERE, despite the name. They carry a float and add the
 * trip's charges for accounting to approve, and they book nothing.
 */
export const CAN_WRITE_SHIPMENTS = [UserRole.ADMINISTRATOR, UserRole.DISPATCH_MANAGER] as const;

/**
 * Removing a booking made in error: the same hands that book one.
 *
 * DERIVED FROM `CAN_WRITE_SHIPMENTS` RATHER THAN REPEATED, because removing a
 * draft is the booking form's own undo and not a separate authority. A
 * dispatcher who types the same trip twice at eight in the morning fixes it
 * themselves; the alternative is a duplicate sitting in the list until an
 * administrator is free, which is how people learn to work around the list.
 *
 * WHAT KEEPS THIS SAFE IS NOT THE LIST, it is the pair of bounds the service
 * applies underneath: DRAFT only (`isShipmentRemovableByDispatch`), and only
 * while nothing — no charge, no payment, no released cash, no adjustment — has
 * been recorded against the trip. A draft carrying any of those is a trip that
 * started, and dispatch is refused it.
 */
export const CAN_REMOVE_DRAFT_SHIPMENTS = CAN_WRITE_SHIPMENTS;

/**
 * Removing a trip that has already run: the administrator alone.
 *
 * A SEPARATE AUTHORITY, not a wider version of the list above. Past DRAFT the
 * crew went out against these figures and the paperwork exists outside the
 * system, so removing the trip is an intervention in the record rather than a
 * correction to a booking — and the trip's charges, payments, cash accounts and
 * unpaid commissions are soft-deleted with it, which is not a thing a
 * dispatcher should be able to set off.
 *
 * THE LINE THE ADMINISTRATOR DOES NOT CROSS is money that has actually moved: a
 * paid commission, a paid adjustment or a recovered deduction refuses the
 * removal outright, exactly as `assertNothingPaid` refuses a late correction.
 * The vouchers behind those have to keep reconciling, and no amount of role
 * beats that.
 *
 * The route guard is necessarily the UNION of this and the list above —
 * `RolesGuard` cannot see the shipment's status — so the service makes the
 * decision, in the same shape as the transition map and the client payment's
 * verification check.
 */
export const CAN_REMOVE_ANY_SHIPMENT = [UserRole.ADMINISTRATOR] as const;

/**
 * Charges, the gas rate override, releasing cash, and computing commissions.
 *
 * All of it decides money rather than movement, so it belongs to accounting
 * even though operations owns the trip itself. The gas override in particular
 * moves the commission base for everyone on the shipment.
 *
 * BOTH DISPATCH ROLES ARE ABSENT ON PURPOSE, and this is the one exclusion in
 * this file that is a control rather than a job description. A dispatcher and a
 * dispatch manager both hold trip cash floats — they are liquidation custodians
 * — so releasing cash would let them pay themselves, and
 * `CAN_DECIDE_LIQUIDATION` below is the same list, so approving would let them
 * sign off their own float. Everything else they do is dispatch, which is why
 * they sit in `CAN_WRITE_SHIPMENTS` instead.
 */
export const CAN_WRITE_SHIPMENT_MONEY = [UserRole.ADMINISTRATOR, UserRole.ACCOUNTING] as const;

/**
 * Asking accounting to release a trip's cash.
 *
 * THE MIRROR IMAGE OF THE LIST ABOVE, and it exists because of it. Dispatch is
 * kept out of `CAN_WRITE_SHIPMENT_MONEY` so that a dispatch manager cannot pay
 * their own float — a real control, and the price of it was that the person who
 * knows the truck leaves at five had no way to say so inside the system. This
 * gives them the ask and nothing more: accounting still decides, still pays and
 * still attaches the proof.
 *
 * THE DISPATCH MANAGER, NOT THE DISPATCHER, on the same reasoning that puts
 * payees and the rate chain with the manager. A dispatcher is routinely the
 * recipient of the float, and the person who receives cash should not also be
 * the person who requests it — the supervisor sitting next to them can, which
 * is one desk away rather than two floors.
 *
 * ACCOUNTING IS ABSENT, which is not an oversight. They release cash directly;
 * a request they raised and then approved themselves would be a longer route to
 * the same row, and would put a second, quieter path through a control that
 * exists to have exactly one.
 */
/**
 * Booking a client's payment against a trip.
 *
 * WIDER THAN `CAN_WRITE_SHIPMENT_MONEY`, and the only write list here that is.
 * Every other figure on a trip is DECIDED by the office: what to charge, what to
 * release, what to pay the crew. A client's payment is not decided at all — it
 * happened, and the dispatch manager who moved the freight is routinely the
 * first person to hear that it did.
 *
 * THE DISPATCH MANAGER'S PRESENCE HERE IS NOT A HOLE IN THE FLOAT CONTROL, and
 * it looks enough like one to be worth stating. They are kept out of
 * `CAN_WRITE_SHIPMENT_MONEY` because they hold trip cash and releasing it would
 * let them pay themselves — a rule about money going OUT to the crew. A client's
 * payment comes IN. It reaches nobody's pocket, it moves no variance, and it is
 * unverified until accounting says otherwise.
 *
 * WHAT KEEPS IT SAFE IS NOT THIS LIST, it is `CAN_VERIFY_CLIENT_PAYMENT` below:
 * anything recorded by somebody who cannot verify arrives UNVERIFIED and stays
 * in accounting's queue until a second person matches it to the bank. Widening
 * this list without that one is the change that makes the control cosmetic,
 * which is worth knowing before anybody does it.
 *
 * THE DISPATCHER IS ABSENT, on the same reasoning that puts payees and the
 * rate chain with the manager: the supervisor answers for what was sold, and is
 * who a client rings about an invoice. They may still READ the balance.
 */
export const CAN_RECORD_CLIENT_PAYMENT = [
  ...CAN_WRITE_SHIPMENT_MONEY,
  UserRole.DISPATCH_MANAGER,
] as const;

/**
 * Checking one against the bank, and querying it back when it does not match.
 *
 * `CAN_WRITE_SHIPMENT_MONEY`, derived rather than repeated so the desk that
 * decides a trip's money is the desk that confirms what came in for it. The
 * dispatch manager is absent BY CONSTRUCTION: they are the person whose work is
 * being checked, and a role that could verify its own entries would leave this
 * state meaning nothing at all.
 *
 * ACCOUNTING RECORDING A PAYMENT DIRECTLY does not land in this queue — see
 * `ClientPaymentsService`, which verifies on the spot and stamps them. That is
 * not a loophole: the queue exists to hold work that needs a SECOND pair of
 * eyes, and an accountant who books a payment they are looking at the statement
 * for has already been both people. A queue padded with self-evident rows is a
 * queue that gets bulk-cleared without reading.
 */
export const CAN_VERIFY_CLIENT_PAYMENT = CAN_WRITE_SHIPMENT_MONEY;

/**
 * Recording that the broker was paid their cut, and checking it.
 *
 * The same two lists as a client payment, and for the same reason: the
 * dispatch manager is who hears the broker was paid, and accounting confirms
 * it. A dispatch manager's entry waits UNVERIFIED; an accountant's is verified
 * on the spot. Derived so the two controls cannot drift apart.
 */
export const CAN_RECORD_THIRD_PARTY_PAYMENT = CAN_RECORD_CLIENT_PAYMENT;
export const CAN_VERIFY_THIRD_PARTY_PAYMENT = CAN_VERIFY_CLIENT_PAYMENT;

/**
 * The overhead ledger: what it costs to keep the company open.
 *
 * NOT `CAN_WRITE_SHIPMENT_MONEY`, and the difference is not cosmetic. That
 * bundle is about a TRIP's money and every controller behind it takes a
 * shipment id; this record has no trip, so borrowing the name would put a
 * shipment-shaped authority on a company-shaped record and the next person to
 * read it would look for the trip it guards.
 *
 * It resolves to the same two roles as `CAN_WRITE_FINANCIAL_MASTER_DATA`, and
 * that agreement is the point rather than a coincidence: the desk that decides
 * how a peso is CLASSIFIED is the desk that records the company's own costs.
 * Declared separately all the same — expense categories are a directory and
 * this is a ledger, so one moving is not a reason for the other to.
 *
 * BOTH DISPATCH ROLES ARE ABSENT, and here that is a job description rather
 * than a control. Nothing a dispatcher does touches the office lease; they are
 * excluded from the READ side too, which is the narrower call and the
 * deliberate one — `CAN_READ_SHIPMENTS` admits them to a trip's costs because
 * they run the trip, and there is no equivalent claim on the payroll bill.
 */
export const CAN_WRITE_OPERATION_EXPENSES = [UserRole.ADMINISTRATOR, UserRole.ACCOUNTING] as const;

/**
 * Reading it: the two above plus MANAGEMENT, which is the shape every read
 * bundle in this file takes. They answer for the company's margin and record
 * none of it.
 *
 * CREW ARE ABSENT for the reason `CompanyPaidExpensesController` spells out and
 * more so: a portal session that could read the overhead ledger could assemble
 * the company's cost base from a phone.
 */
export const CAN_READ_OPERATION_EXPENSES = [
  ...CAN_WRITE_OPERATION_EXPENSES,
  UserRole.MANAGEMENT,
] as const;

/**
 * The company's profit and loss over a period.
 *
 * THE SAME LIST AS THE OVERHEAD LEDGER, and derived from it rather than
 * repeated, because the report CONTAINS that ledger: its bottom line is gross
 * profit minus every operation expense in the window, and the breakdown names
 * each category and what it cost. Anyone who may read this can therefore
 * reconstruct `/operation-expenses` from it, so a wider list here would hand
 * dispatch the overhead they are deliberately refused one screen over — by the
 * back door, and while the front one stayed locked.
 *
 * THAT IS THE WHOLE ARGUMENT, and it is worth stating because the instinct runs
 * the other way. A dispatcher may already read any single trip's gross profit —
 * `CAN_READ_SHIPMENTS` admits them, because a trip is what their job turns on —
 * so the trip half of this report is nothing new to them. The overhead half is,
 * and there is no version of this report without it: a P&L that stopped at
 * gross profit would not be one.
 *
 * MANAGEMENT IS ALREADY IN IT, which matters more here than anywhere else in
 * this file. They answer for the company's margin and record none of it, and
 * this is the screen that question is asked from.
 */
export const CAN_READ_PROFIT_AND_LOSS = CAN_READ_OPERATION_EXPENSES;

export const CAN_REQUEST_ALLOWANCE = [UserRole.ADMINISTRATOR, UserRole.DISPATCH_MANAGER] as const;

/**
 * Deciding one: the same hands that release the cash, because that is what an
 * approval does. Derived rather than repeated so the two cannot part company.
 */
export const CAN_DECIDE_ALLOWANCE_REQUEST = CAN_WRITE_SHIPMENT_MONEY;

/**
 * Correcting the gross rate or the broker cut after the trip has left DRAFT.
 *
 * A SEPARATE LIST FROM BOTH ITS NEIGHBOURS, and it has to be. The rate chain is
 * not `CAN_WRITE_SHIPMENTS`, which is every dispatcher — a gross rate moves the
 * commission base for everyone on the trip, so correcting one after the crew
 * are on the road is not the booking form's business. Nor is it
 * `CAN_WRITE_SHIPMENT_MONEY`: that list decides what gets PAID OUT against the
 * figure, and the two are different questions even where the people overlap.
 *
 * ACCOUNTING RATHER THAN THE DISPATCH MANAGER, which is a narrowing and not the
 * obvious one, so it is written down here. The correction used to sit with the
 * supervisor who sold the trip, on the reading that the negotiator owns the
 * agreed figure. What it is in practice is a book correction: it now runs to
 * COMPLETED, which means most of the corrections it will carry arrive after the
 * accounts were approved, against a figure the dispatch side already signed off
 * once. Leaving it with them lets the seller restate their own sale after the
 * trip is settled; accounting restates it against the paperwork instead.
 *
 * WHAT STOPS THIS BEING A BACK DOOR is not the role list, it is the guard the
 * service applies underneath: the correction is refused once any commission has
 * been PAID, exactly as a late charge is. Commissions computed but unpaid go
 * stale and are recomputed. That guard carries more weight than it used to —
 * the status half now stops only at COMPLETED — so anyone who widens this list
 * should read `assertNothingPaid` first. That is the line that matters, and it
 * does not move.
 */
export const CAN_EDIT_RATE_CHAIN = [UserRole.ADMINISTRATOR, UserRole.ACCOUNTING] as const;

/**
 * Submitting a liquidation, and editing the lines that go into it.
 *
 * CREW is in this list and in almost no other: liquidating the trip's cash is
 * the one thing the portal exists for. A crew session is confined to trips it
 * worked, checked against the record rather than the route, so the widened role
 * list does not widen what any individual can reach.
 *
 * DISPATCHER and DISPATCH_MANAGER are here for the same reason as CREW and not
 * for the office one: they hold floats, so they have their own accounts to
 * explain. Being in this list does NOT let them touch anybody else's — all
 * three are in `ROLES_CONFINED_TO_THEIR_OWN_FLOAT`, and the service checks
 * custodianship on every one of these methods. What none of them can do is
 * decide an account — see `CAN_DECIDE_LIQUIDATION`.
 *
 * ADMINISTRATOR and ACCOUNTING are here for the office reason, and are the only
 * two who may act on an account that is not theirs: crews call figures in from
 * the road as often as they type them, and `LiquidationHistory` names whoever
 * actually acted — so submitting on someone's behalf is recorded, not
 * disguised.
 */
export const CAN_SUBMIT_LIQUIDATION = [
  UserRole.ADMINISTRATOR,
  UserRole.ACCOUNTING,
  UserRole.CREW,
  UserRole.DISPATCH_MANAGER,
  UserRole.DISPATCHER,
] as const;

/**
 * Uploading an attachment.
 *
 * The same list, for the same reason: a receipt photograph is the crew's half
 * of a liquidation. What may be READ back is decided per receipt, against the
 * trip it hangs off.
 *
 * IT SURVIVES BEING AN ALIAS through the deposit slips a dispatch manager now
 * attaches to a client payment, and only because they were already in the list
 * for their own float. A recorder who was NOT already here would have to break
 * the alias rather than be added to it — being able to attach a document is not
 * being able to submit somebody's cash account.
 */
export const CAN_UPLOAD_RECEIPTS = CAN_SUBMIT_LIQUIDATION;

/**
 * Adding a billable expense or an additional charge to a trip.
 *
 * WIDER THAN `CAN_WRITE_SHIPMENT_MONEY` by the DISPATCHER alone, and safe for
 * the same reason a dispatch manager's client payment is: what they add arrives
 * UNVERIFIED and counts toward nothing — not the client's balance, not the
 * commission base, not the margin — until `CAN_APPROVE_SHIPMENT_CHARGE`
 * approves it. Unlike a payment, an unapproved charge counts for NOTHING,
 * because a charge is a decision about what the client owes, and that decision
 * stays accounting's.
 *
 * Their edits and removals are confined to rows accounting has not approved;
 * see `ShipmentChargesService.assertMayAlter`.
 */
export const CAN_ADD_SHIPMENT_CHARGE = [...CAN_WRITE_SHIPMENT_MONEY, UserRole.DISPATCHER] as const;

/** Approving one, or returning it with a reason. Accounting's, by derivation. */
export const CAN_APPROVE_SHIPMENT_CHARGE = CAN_WRITE_SHIPMENT_MONEY;

/**
 * Returning, approving and reversing a liquidation, and settling the variance.
 *
 * All of it is `CAN_WRITE_SHIPMENT_MONEY` — approval posts cost to the P&L and
 * settlement moves cash, which is accounting's call in exactly the way the gas
 * override and the commission computation already are.
 *
 * Deriving this from that list rather than repeating it is what keeps the
 * dispatch manager out of BOTH by one edit: they may submit their float's
 * liquidation and may never be the one who approves it.
 */
export const CAN_DECIDE_LIQUIDATION = CAN_WRITE_SHIPMENT_MONEY;

/**
 * Who may drive each status transition.
 *
 * The route-level `@Roles` on the transition endpoint is necessarily the union
 * of these, because the guard cannot see the request body. This map is the
 * real policy and the controller applies it per target status, so that
 * dispatch cannot close a trip and accounting cannot dispatch one. Declared
 * here rather than inline for the same reason as everything else in this file:
 * a policy scattered across handlers is impossible to audit as a whole.
 */
export const ROLES_BY_TRANSITION: Readonly<Record<number, readonly UserRole[]>> = {
  [ShipmentStatus.DISPATCHED]: CAN_WRITE_SHIPMENTS,
  [ShipmentStatus.IN_TRANSIT]: CAN_WRITE_SHIPMENTS,
  [ShipmentStatus.DELIVERED]: CAN_WRITE_SHIPMENTS,
  // Where the empty went is a dispatch fact, recorded by whoever ran the trip.
  [ShipmentStatus.EMPTY_AT_HOLDING_YARD]: CAN_WRITE_SHIPMENTS,
  [ShipmentStatus.EMPTY_RETURNED]: CAN_WRITE_SHIPMENTS,
  // Closing asserts the money is settled, which is accounting's call.
  [ShipmentStatus.COMPLETED]: CAN_WRITE_SHIPMENT_MONEY,
  // Calling off a booking is dispatch's decision, like booking it was. The
  // service refuses it once anything is recorded against the trip.
  [ShipmentStatus.CANCELLED]: CAN_WRITE_SHIPMENTS,
};

export const CAN_TRANSITION_SHIPMENTS = [
  UserRole.ADMINISTRATOR,
  UserRole.ACCOUNTING,
  UserRole.DISPATCH_MANAGER,
] as const;

/** Every signed-in role, for routes about the caller themselves. */
export const ANY_SIGNED_IN_ROLE = [
  UserRole.ADMINISTRATOR,
  UserRole.ACCOUNTING,
  UserRole.MANAGEMENT,
  UserRole.CREW,
  UserRole.DISPATCH_MANAGER,
  UserRole.DISPATCHER,
] as const;
