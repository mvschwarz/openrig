export interface ReplayArtifact {
  content: string;
  sha256: string;
}

export interface ReplayQueueHistory {
  name: string;
  rows: {
    qitem_id: string;
    ts_created: string;
    source_session: string;
    destination_session: string;
    tags: string | null;
    handed_off_from: string | null;
  }[];
  transitions: {
    transition_id: string;
    qitem_id: string;
    ts: string;
    state: string;
    actor_session: string;
    identity_provenance: string | null;
  }[];
}
