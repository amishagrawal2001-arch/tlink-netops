// ═════════════════════════════════════════════════════════════════════════════
// Push Status Service
//
// Single source of truth for "is this node's startup config being pushed right
// now, and what stage is it at?". Lifts what used to be a singleton field on
// the side-panel component into a shared signal so:
//
//   • The canvas can render a pulsing ring around any node whose push is in
//     flight, regardless of which node the side panel is showing.
//   • The side-panel button can swap its label for a per-stage indicator
//     ("Connecting…" / "Sending…" / "Committing…") that tracks the real
//     stage of the SSH session.
//
// Per-node — concurrent pushes to different nodes don't share state.
// ═════════════════════════════════════════════════════════════════════════════

import { Injectable } from '@angular/core'
import { BehaviorSubject, Observable } from 'rxjs'
import { map, distinctUntilChanged } from 'rxjs/operators'

/** Coarse-grained stages of a push. The UI maps these to spinner + label;
 *  the side-panel push driver advances through them as the SSH session
 *  progresses. `'idle'` is the absence of an active push. */
export type PushStage = 'idle' | 'connecting' | 'sending' | 'committing' | 'done' | 'failed'

export interface PushStatus {
    stage: PushStage
    /** Optional one-line detail for the UI — host being connected to,
     *  command count being sent, etc. */
    detail?: string
}

const IDLE: PushStatus = { stage: 'idle' }

@Injectable({ providedIn: 'root' })
export class PushStatusService {

    private _byNode$ = new BehaviorSubject<Map<string, PushStatus>>(new Map())

    /** Observable of the full map. Emits a new Map reference on every
     *  change so OnPush change detection picks it up. */
    readonly statusByNode$: Observable<Map<string, PushStatus>> = this._byNode$.asObservable()

    /** Convenience: stream of just one node's status. Emits IDLE when
     *  the node has no entry. distinctUntilChanged keeps subscribers
     *  quiet when nothing changed for them. */
    statusFor (nodeId: string): Observable<PushStatus> {
        return this.statusByNode$.pipe(
            map(m => m.get(nodeId) ?? IDLE),
            distinctUntilChanged((a, b) => a.stage === b.stage && a.detail === b.detail),
        )
    }

    /** Synchronous read. Useful for one-off checks. */
    snapshot (nodeId: string): PushStatus {
        return this._byNode$.value.get(nodeId) ?? IDLE
    }

    /** Synchronous predicate — true when this node has an in-flight
     *  push (connecting / sending / committing). Used by the canvas to
     *  toggle the pulsing-ring CSS class. */
    isActive (nodeId: string): boolean {
        const s = this.snapshot(nodeId).stage
        return s === 'connecting' || s === 'sending' || s === 'committing'
    }

    /** Set a node's stage. Emits a new Map so subscribers fire. */
    setStage (nodeId: string, stage: PushStage, detail?: string): void {
        const next = new Map(this._byNode$.value)
        next.set(nodeId, { stage, detail })
        this._byNode$.next(next)
    }

    /** Clear a node's entry (back to idle). Use after the final result
     *  is stored in the side panel's per-node state. */
    clear (nodeId: string): void {
        const cur = this._byNode$.value
        if (!cur.has(nodeId)) { return }
        const next = new Map(cur)
        next.delete(nodeId)
        this._byNode$.next(next)
    }

    /** Number of nodes with an active push — used by future global
     *  "N pushes in progress" indicator. */
    get activeCount (): number {
        let n = 0
        for (const s of this._byNode$.value.values()) {
            if (s.stage === 'connecting' || s.stage === 'sending' || s.stage === 'committing') { n++ }
        }
        return n
    }
}
