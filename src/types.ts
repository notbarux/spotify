export interface SpotifySession {
  accessToken: string;
  refreshToken?: string | null;
  expiresAt: number;
}

export interface SpotifyImage {
  url: string;
  height?: number | null;
  width?: number | null;
}

export interface SpotifyArtist {
  id: string;
  name: string;
  images?: SpotifyImage[];
  type?: string;
}

export interface SpotifyUser {
  id: string;
  display_name?: string;
  images?: SpotifyImage[];
}

export interface SpotifyPlaylist {
  id: string;
  name: string;
  owner?: Pick<SpotifyUser, "id"> | null;
  images?: SpotifyImage[];
  snapshot_id?: string;
  items?: { total?: number } | null;
  tracks?: { total?: number } | null;
  description?: string;
}

export interface SpotifyTrack {
  id: string;
  uri: string;
  type: string;
  name: string;
  duration_ms?: number;
  external_ids?: {
    isrc?: string;
  };
  artists?: SpotifyArtist[];
  album?: {
    name?: string;
    release_date?: string;
    images?: SpotifyImage[];
  };
}

export interface SpotifyPlaylistItem {
  item?: SpotifyTrack | null;
  track?: SpotifyTrack | null;
  is_local?: boolean;
}

export interface Assignment {
  id: string;
  artistId: string;
  targetId: string;
}

export interface AssignmentPreview extends Assignment {
  artist: SpotifyArtist;
  target: SpotifyPlaylist;
  tracks: SpotifyTrack[];
  alreadyInTarget: number;
  coveredByAnotherAssignment: number;
}

export interface TargetPreview {
  targetId: string;
  target?: SpotifyPlaylist;
  tracks: SpotifyTrack[];
  added: boolean;
}

export interface BulkPreview {
  assignments: AssignmentPreview[];
  targets: TargetPreview[];
  skippedItems: number;
}

export interface SpotifyConfig {
  clientId: string;
  redirectUri: string;
}
