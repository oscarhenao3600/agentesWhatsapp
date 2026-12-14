const mongoose = require('mongoose');
const { encrypt, decrypt, isEncrypted } = require('../utils/encryption');

const branchSchema = new mongoose.Schema({
  business: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Business',
    required: true
  },
  name: {
    type: String,
    required: [true, 'El nombre de la sucursal es obligatorio'],
    trim: true
  },
  address: {
    street: String,
    city: String,
    state: String
  },
  phone: {
    type: String,
    required: [true, 'El teléfono de contacto es obligatorio']
  },
  whatsappNumberId: {
    type: String,
    default: ''
  },
  whatsappVerifyToken: {
    type: String,
    default: ''
  },
  accessToken: {
    type: String,
    default: '',
    set: function(value) {
      if (value && typeof value === 'string' && !isEncrypted(value)) {
        return encrypt(value);
      }
      return value;
    },
    get: function(value) {
      return decrypt(value);
    }
  },
  gatewayType: {
    type: String,
    enum: ['baileys', 'whatsapp_web', 'meta'],
    default: () => process.env.DEFAULT_GATEWAY_TYPE || 'baileys'
  },
  whatsappConnected: {
    type: Boolean,
    default: false
  },
  whatsappPhoneNumber: {
    type: String,
    default: ''
  },
  isActive: {
    type: Boolean,
    default: true
  }
}, {
  timestamps: true
});

module.exports = mongoose.model('Branch', branchSchema);
