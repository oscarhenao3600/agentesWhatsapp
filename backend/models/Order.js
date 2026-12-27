const mongoose = require('mongoose');

const orderSchema = new mongoose.Schema({
  branch: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Branch',
    required: true
  },
  customerPhone: {
    type: String,
    required: true
  },
  customerName: String,
  customerOrigin: String,
  items: [{
    product: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Product'
    },
    name: String,
    quantity: {
      type: Number,
      default: 1
    },
    price: Number,
    total: Number
  }],
  subtotal: Number,
  deliveryFee: {
    type: Number,
    default: 0
  },
  total: {
    type: Number,
    required: true
  },
  status: {
    type: String,
    enum: ['pending', 'confirmed', 'preparing', 'ready', 'delivered', 'cancelled'],
    default: 'pending'
  },
  commissionStatus: {
    type: String,
    enum: ['pending', 'paid', 'exempt'],
    default: 'pending'
  },
  commissionAmount: {
    type: Number,
    default: 0
  },
  bookingSource: {
    type: String,
    enum: ['whatsapp_bot', 'web_direct'],
    default: 'whatsapp_bot'
  },
  webReservationCode: String,
  commissionExempt: {
    type: Boolean,
    default: false
  },
  deliveryAddress: String,
  notes: String,
  orderType: {
    type: String,
    enum: ['order', 'reservation'],
    default: 'order'
  },
  checkIn: Date,
  checkOut: Date,
  guestsCount: Number,
  roomType: String,
  googleCalendarEventId: String,
  googleCalendarEventLink: String
}, {
  timestamps: true
});

module.exports = mongoose.model('Order', orderSchema);
