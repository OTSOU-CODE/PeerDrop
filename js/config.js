/**
 * PeerDrop v2.0 — Central Configuration & Constants
 */

export const APP_VERSION = '2.0.0';
export const PROTOCOL_VERSION = 2;

export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 chars, 256 % 32 === 0
export const ROOM_CODE_LENGTH = 6;
export const ROOM_CODE_REGEX = /^[A-HJ-NP-Z2-9]{6,8}$/;
export const FILE_ID_REGEX = /^f_[a-f0-9-]{8,36}$/i;
export const SAFE_THUMB_REGEX = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

export const MAX_NAME_LENGTH = 32;
export const MAX_FILENAME_LENGTH = 255;
export const MAX_MIME_LENGTH = 127;
export const MAX_THUMB_BYTES = 64 * 1024; // 64 KB encoded string cap
export const MAX_THUMB_SOURCE_BYTES = 10 * 1024 * 1024; // 10 MB source image cap
export const MAX_CHAT_UTF8_BYTES = 4096;
export const MAX_CHAT_AST_NODES = 200;
export const MAX_SIGNAL_FRAME_BYTES = 16 * 1024;
export const MAX_MESSAGES = 200;
export const MAX_FILES = 100;
export const MAX_DEDUPE_IDS = 1000;
export const MAX_OUTBOX = 20;
export const MAX_AVATAR_CACHE = 200;
export const MAX_PEER_WARN = 16;
export const MAX_ROOM_PEERS = 32;

// Transfer engine tuning
export const DEFAULT_CHUNK_SIZE = 64 * 1024; // 64 KB safe ceiling on raw DataChannel
export const MIN_CHUNK_SIZE = 16 * 1024;     // 16 KB baseline SCTP safety
export const BUFFER_HIGH_WATERMARK = 1024 * 1024; // 1 MB
export const BUFFER_LOW_THRESHOLD = 256 * 1024;   // 256 KB
export const MAX_CONCURRENT_TRANSFERS = 3;
export const TRANSFER_OPEN_TIMEOUT_MS = 15000;
export const TRANSFER_REQUEST_TIMEOUT_MS = 25000;
export const TRANSFER_IDLE_TIMEOUT_MS = 30000;
export const BLOB_REVOKE_DELAY_MS = 60000;
export const BLOB_SAFE_CAP_MOBILE = 1024 * 1024 * 1024;  // 1 GB (flushed in 16 MB Blob parts)
export const BLOB_SAFE_CAP_DESKTOP = 2048 * 1024 * 1024; // 2 GB (flushed in 16 MB Blob parts)
export const DEFAULT_MAX_FILE_SIZE = 2 * 1024 * 1024 * 1024; // 2 GB (higher via FS Access / OPFS)

// Heartbeat & reconnection
export const HEARTBEAT_INTERVAL_MS = 10000;
export const HEARTBEAT_TIMEOUT_MS = 30000;
export const CONNECT_TIMEOUT_MS = 12000;
export const MAX_ID_RETRIES = 5;
export const MAX_RECONNECT_ATTEMPTS = 5;
export const TYPING_THROTTLE_MS = 2500;
export const TYPING_IDLE_STOP_MS = 4000;
export const TYPING_EXPIRE_MS = 5000;

// Rate limits (tokens per refill window)
export const RATE_LIMITS = Object.freeze({
  chat:     { max: 5,  windowMs: 3000 },
  announce: { max: 10, windowMs: 10000 },
  typing:   { max: 1,  windowMs: 2000 },
  reaction: { max: 10, windowMs: 5000 },
  download: { max: 8,  windowMs: 10000 },
  default:  { max: 20, windowMs: 5000 }
});

export const ALLOWED_REACTIONS = Object.freeze(['👍', '❤️', '🔥', '🎉', '😂', '👀']);
export const ALLOWED_THUMB_MIMES = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
export const DANGEROUS_EXTENSIONS = Object.freeze([
  '.exe', '.msi', '.bat', '.cmd', '.ps1', '.vbs', '.vbe', '.js', '.jse',
  '.hta', '.scr', '.apk', '.dmg', '.pkg', '.sh', '.bash', '.command',
  '.html', '.htm', '.svg', '.xhtml', '.lnk', '.reg', '.jar', '.appimage'
]);

export const DEFAULT_ICE_SERVERS = Object.freeze([
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' }
]);

export const STORAGE_KEYS = Object.freeze({
  name: 'peerdrop_name',
  theme: 'peerdrop_theme',
  settings: 'peerdrop_settings',
  sound: 'peerdrop_sound',
  notifPreview: 'peerdrop_notif_preview'
});
