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
  owner?: Pick<SpotifyUser, "id" | "display_name"> | null;
  images?: SpotifyImage[];
  snapshot_id?: string;
  collaborative?: boolean;
  public?: boolean | null;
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
  explicit?: boolean;
  track_number?: number;
  disc_number?: number;
  available_markets?: string[];
  is_playable?: boolean;
  linked_from?: { id?: string; uri?: string; name?: string; type?: string } | null;
  external_ids?: {
    isrc?: string;
  };
  external_urls?: {
    spotify?: string;
  };
  artists?: SpotifyArtist[];
  album?: {
    id?: string;
    name?: string;
    album_type?: "album" | "single" | "compilation" | string;
    release_date?: string;
    release_date_precision?: string;
    images?: SpotifyImage[];
    external_urls?: { spotify?: string };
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
