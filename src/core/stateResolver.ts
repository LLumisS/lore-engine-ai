import type { EntityState, GraphNode, SessionEvent } from '../types';

/**
 * Resolves the effective state of a node:
 * 1. Latest verified SessionEvent (by sessionId desc, createdAt desc) with a matching stateChange.subjectId.
 * 2. Node's staticState (from tags/frontmatter) if not UNKNOWN.
 * 3. Default UNKNOWN state.
 */
export function resolveEffectiveState(
	node: GraphNode,
	events: SessionEvent[],
): EntityState {
	const verifiedEvents = events
		.filter(
			(event) => event.userVerified && event.stateChanges.length > 0,
		)
		.sort((a, b) => {
			if (b.sessionId !== a.sessionId) {
				return b.sessionId - a.sessionId;
			}
			if (b.createdAt !== a.createdAt) {
				return b.createdAt - a.createdAt;
			}
			return a.id.localeCompare(b.id);
		});

	for (const event of verifiedEvents) {
		for (const change of event.stateChanges) {
			if (change.subjectId === node.id) {
				return {
					statusType: change.newStatusType,
					statusNote: change.newStatusNote,
					sessionUpdated: event.sessionId,
					source: 'EVENT',
				};
			}
		}
	}

	if (node.staticState.statusType !== 'UNKNOWN') {
		return { ...node.staticState };
	}

	return {
		statusType: 'UNKNOWN',
		statusNote: node.staticState.statusNote || '',
		sessionUpdated: null,
		source: 'DEFAULT',
	};
}

/**
 * Returns verified events referencing a node, sorted from newest session to oldest.
 */
export function getVerifiedEventsForNode(
	nodeId: string,
	events: SessionEvent[],
): SessionEvent[] {
	return events
		.filter(
			(event) =>
				event.userVerified && event.subjectIds.includes(nodeId),
		)
		.sort((a, b) => {
			if (b.sessionId !== a.sessionId) {
				return b.sessionId - a.sessionId;
			}
			if (b.createdAt !== a.createdAt) {
				return b.createdAt - a.createdAt;
			}
			return a.id.localeCompare(b.id);
		});
}
