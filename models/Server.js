const mongoose = require('mongoose');

const serverSchema = new mongoose.Schema({
  country: { type: String, required: true },
  city: { type: String, required: true },
  countryCode: { type: String, required: true },
  flagEmoji: { type: String },
  ipAddress: { type: String, required: true },
  load: { type: Number, required: true, min: 0, max: 100 },
  pingMs: { type: Number, required: true },
  isPremium: { type: Boolean, default: false },
  protocols: { type: [String], default: ['WireGuard', 'OpenVPN'] },
  isActive: { type: Boolean, default: true },
}, {
  timestamps: true,
});

const Server = mongoose.model('Server', serverSchema);

module.exports = Server;
