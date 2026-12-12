/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module iModels
 */

import { GuidString } from "@itwin/core-bentley";
import { CodeProps } from "@itwin/core-common";
import { _close, _implementationProhibited, _onReservedElementInsert } from "./internal/Symbols";
import { OnElementPropsArg } from "./Element";

/** Types used by the synchronous coordination channels that help multiple briefcases avoid conflicts
 * before they appear in the asynchronous changeset timeline.
 * @beta
 */
export namespace SynchronousChannel {
  /** Arguments for [[SynchronousChannel.Reservations.reserveElements]].
   * @beta
   */
  export interface ReserveElementsArgs {
    /** The elements to reserve. The whole batch succeeds or fails together.
     * @note Every element listed here becomes a *shared* element that must be inserted identically by every briefcase. See the note on [[SynchronousChannel.Reservations]].
     */
    elements: Iterable<{
      /** The federationGuid that stably identifies this element across briefcases. Reservations always require an explicit federationGuid. */
      federationGuid: GuidString;
      classFullName: string;
      /** The Code for this element. When a non-empty [[Code.value]] is supplied, it must be unique across all reservations. Defaults to an empty Code. */
      code?: CodeProps;
    }>;
  }

  /**
   * Interface used to ***reserve*** elements with shared identities as part of [coordinating simultaneous edits]($docs/learning/backend/ConcurrencyControl.md) from multiple briefcases.
   * Unlike **locks** (via [[LockControl]]), which block users from making conflicting changes to existing elements, **reservations** can be used to communicate "in-flight"
   * changes between briefcases, allowing users to concurrently add and use identical dependencies (e.g., component definitions, schemas, etc.) without introducing conflicts.
   *
   * @note A reserved element is a *shared* element: every briefcase that inserts it must insert the **exact same element**. The reservation assigns a single shared
   * ElementId that all briefcases use, and when multiple briefcases push their inserts they are merged together as one row rather than producing a conflict.
   * Because these duplicate inserts are silently collapsed, the property values written by each briefcase are **not** reconciled — if two briefcases insert the same reserved
   * element with *different* contents, one briefcase's values win arbitrarily and the other's changes will be lost. Callers are therefore responsible for ensuring that every
   * insert of a given reserved element has the same property values across all briefcases.  Only use reservations for content that is deterministically identical everywhere.
   * Inserts are only collapsed when they agree on the element's identity (its class, FederationGuid, and Code). If a briefcase rebases an insert of a reserved ElementId whose
   * identity differs from the element already present, the inserts are not collapsed and the rebase fails.
   *
   * Likewise, when a briefcase rebases its local changes onto changesets that already contain a reserved element, it does not re-insert an aspect of that element, or a
   * relationship derived from `BisCore:ElementRefersToElements` or `BisCore:ElementDrivesElement` that refers to it, when it is identical (apart from its id) to one inserted by
   * another briefcase. Briefcases adding the same aspects and relationships to a shared element therefore converge on a single copy of each. Aspects and relationships that
   * differ in any property are kept, as are repeated copies inserted by the same briefcase.
   * @see [[IModelDb.reservations]] to access the reservations for an iModel.
   * @beta
   */
  export interface Reservations {
    /** @internal*/
    readonly [_implementationProhibited]: unknown;

    /** @internal true if this Reservations uses a server-based concurrency approach. */
    readonly isServerBased: boolean;

    /**
     * Close the local reservation database
     * @internal
     */
    [_close]: () => void;

    /**
     * Notification that a new element with an explicitly-set federationGuid is being inserted. Called by [[Element.onInsert]]
     * @internal
     */
    [_onReservedElementInsert]: (arg: OnElementPropsArg) => void;

    /**
     * Determine whether an ID has already been reserved for a future element with the given federationGuid.
     * @note Due to local caching, a return value of `false` cannot be taken as a guarantee that no other briefcase has already reserved the same
     * element, only that a reservation for the element with the given federationGuid was seen as of the last call to [[reserveElements]].
     * @throws [ElementReservationError]($common) if the federationGuid is not a valid GUID.
     */
    needsElementReservation(federationGuid: GuidString): boolean;

    /**
     * Acquire reservations for one or more elements from the reservation service, if required and not already reserved by another user.
     * @note Reserving an element establishes a shared identity that every briefcase must insert *identically*. See the note on [[SynchronousChannel.Reservations]] for why divergent
     * inserts of the same reserved element are unsafe.
     * @throws Error if the requested elements are inconsistent with existing reservations, or if any other error occurs while updating the reservations.
     */
    reserveElements(args: ReserveElementsArgs): Promise<void>;
  }

}
