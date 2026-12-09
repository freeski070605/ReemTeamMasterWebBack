import { Schema, model, HydratedDocument, InferSchemaType } from 'mongoose';
import { USER_ROLES, resolveUserRole, isAdminRole } from '../constants/roles';

const userSchema = new Schema({
  username: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    minlength: 3,
  },
  email: {
    type: String,
    required: true,
    unique: true,
    trim: true,
    lowercase: true,
  },
  passwordHash: {
    type: String,
    // Keep legacy records savable if they predate credential-only auth.
    required: function() {
      return (this.isNew && !(this as any).robloxUserId) || !!(this as any).passwordHash;
    },
  },
  // Roblox identity is verified by the ReemTeam backend from trusted game-server requests.
  robloxUserId: {
    type: String,
    default: null,
    unique: true,
    sparse: true,
    index: true,
  },
  robloxUsername: {
    type: String,
    default: null,
    maxlength: 64,
  },
  passwordResetTokenHash: {
    type: String,
    default: null,
  },
  passwordResetExpiresAt: {
    type: Date,
    default: null,
  },
  refreshSessions: {
    type: [{
      tokenHash: {
        type: String,
        required: true,
      },
      expiresAt: {
        type: Date,
        required: true,
      },
      persistent: {
        type: Boolean,
        required: true,
        default: true,
      },
      userAgent: {
        type: String,
        default: null,
      },
      createdAt: {
        type: Date,
        default: Date.now,
      },
      lastUsedAt: {
        type: Date,
        default: Date.now,
      },
    }],
    default: [],
  },
  avatarUrl: {
    type: String,
    default: '/avatars/default.svg',
  },
  avatarImageData: {
    type: Buffer,
    default: null,
  },
  avatarImageContentType: {
    type: String,
    default: null,
  },
  avatarImageUpdatedAt: {
    type: Date,
    default: null,
  },
  vipStatus: {
    type: String,
    enum: ['NONE', 'PENDING', 'ACTIVE', 'PAUSED', 'CANCELED', 'DEACTIVATED', 'COMPLETED'],
    default: 'NONE',
    index: true,
  },
  vipSince: {
    type: Date,
    default: null,
  },
  vipExpiresAt: {
    type: Date,
    default: null,
  },
  vipSubscriptionId: {
    type: String,
    default: null,
    index: true,
  },
  vipSubscriptionIds: {
    sandbox: {
      type: String,
      default: null,
    },
    production: {
      type: String,
      default: null,
    },
  },
  squareCustomerId: {
    type: String,
    default: null,
    index: true,
  },
  squareCustomerIds: {
    sandbox: {
      type: String,
      default: null,
    },
    production: {
      type: String,
      default: null,
    },
  },
  role: {
    type: String,
    enum: USER_ROLES,
    required: true,
    default: 'user',
    index: true,
  },
  isBanned: {
    type: Boolean,
    required: true,
    default: false,
    index: true,
  },
  isFrozen: {
    type: Boolean,
    required: true,
    default: false,
    index: true,
  },
  adminNotes: {
    type: [String],
    default: [],
  },
  tags: {
    type: [String],
    default: [],
  },
  riskFlags: {
    type: [String],
    default: [],
  },
  contentSafe: {
    type: Boolean,
    default: true,
  },
  isAdmin: {
    type: Boolean,
    required: true,
    default: false,
  },
}, {
  timestamps: true,
});

userSchema.pre('validate', function syncLegacyRoleFields() {
  const user = this as any;
  user.role = resolveUserRole(user.role, !!user.isAdmin);
  user.isAdmin = isAdminRole(user.role);

  if (!Array.isArray(user.adminNotes)) {
    user.adminNotes = [];
  }
});

userSchema.virtual('id').get(function() {
  return this._id.toHexString();
});

// Ensure virtuals are included in toJSON outputs
userSchema.set('toJSON', {
  virtuals: true
});

export type IUser = InferSchemaType<typeof userSchema>;
export type UserDocument = HydratedDocument<IUser>;

export default model<UserDocument>('User', userSchema);
