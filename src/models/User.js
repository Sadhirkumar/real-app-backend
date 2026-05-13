const mongoose = require('mongoose');

const userSchema = new mongoose.Schema(
  {
    username: { type: String, required: true, unique: true, trim: true, minlength: 2, maxlength: 32 },
    passwordHash: { type: String, required: true, select: false },
    lastSeenAt: { type: Date },
    avatar: { type: String, default: null }, // URL to profile picture
  },
  { timestamps: true }
);

userSchema.index({ username: 1 }, { unique: true });

module.exports = mongoose.model('User', userSchema);

