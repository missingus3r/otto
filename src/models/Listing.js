import mongoose from 'mongoose';

const CATEGORIES = [
  'electronica',
  'hogar',
  'vehiculos',
  'ropa',
  'libros',
  'deportes',
  'musica',
  'servicios',
  'otros',
];

const photoSchema = new mongoose.Schema(
  {
    path: { type: String, required: true },
    thumbPath: { type: String, default: '' },
    order: { type: Number, default: 0 },
  },
  { _id: false }
);

// Provenance of a listing. Default is a real platform user. 'reddit' listings
// are seeded by the ingestion service from public subreddit posts so the
// marketplace has supply even with no human users yet. externalId is left
// UNSET for user listings so the sparse-unique index only constrains imports.
const sourceSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ['user', 'reddit'], default: 'user' },
    externalId: { type: String }, // reddit fullname, e.g. "t3_abc123"
    url: { type: String, default: '' }, // permalink to the original post
    author: { type: String, default: '' }, // reddit username (no contact info)
    subreddit: { type: String, default: '' },
    postedAt: { type: Date }, // original post time (for staleness disclaimer)
    fetchedAt: { type: Date },
    // True when the listing photo is a category placeholder we attached because
    // the original post had no usable image — the UI shows an "ilustrativa"
    // disclaimer in that case.
    illustrativeImage: { type: Boolean, default: false },
  },
  { _id: false }
);

const listingSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  title: { type: String, required: true, trim: true },
  description: { type: String, default: '' },
  type: { type: String, enum: ['sell', 'swap', 'buy'], required: true },
  priceMin: { type: Number, default: 0 },
  priceMax: { type: Number, default: 0 },
  currency: { type: String, default: 'UYU' },
  swapForDescription: { type: String, default: '' },

  // Backwards compat — first photo mirrored here.
  photoPath: { type: String, default: '' },
  thumbPath: { type: String, default: null },

  // New: up to 6 photos.
  photos: { type: [photoSchema], default: [] },

  category: {
    type: String,
    enum: CATEGORIES,
    default: 'otros',
    index: true,
  },

  // Provenance (user vs reddit import).
  source: { type: sourceSchema, default: () => ({ kind: 'user' }) },

  // Geo
  city: { type: String, default: '', maxlength: 80, index: true },

  status: {
    type: String,
    enum: ['open', 'matched', 'closed', 'cancelled'],
    default: 'open',
  },
  tags: [{ type: String }],
  flagged: { type: Boolean, default: false },
  flaggedAt: { type: Date },
  flagReason: { type: String, default: '' },
  moderationStatus: {
    type: String,
    enum: ['pending', 'approved', 'rejected'],
    default: 'approved',
  },
  // Moderation appeal
  appealReason: { type: String, default: '' },
  appealAt: { type: Date },

  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

listingSchema.index({ status: 1, type: 1 });
listingSchema.index({ status: 1, category: 1 });
listingSchema.index({ city: 1, status: 1 });
listingSchema.index({ 'source.kind': 1, status: 1 });
// Dedup imports: only listings that actually carry an externalId are indexed.
listingSchema.index({ 'source.externalId': 1 }, { unique: true, sparse: true });

// Text index for manual search
listingSchema.index({ title: 'text', description: 'text' });

listingSchema.pre('save', function (next) {
  this.updatedAt = new Date();
  next();
});

export { CATEGORIES };
export default mongoose.models.Listing || mongoose.model('Listing', listingSchema);
