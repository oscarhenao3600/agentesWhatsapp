const Order = require('../models/Order');
const Branch = require('../models/Branch');
const Business = require('../models/Business');

const validateBusinessAccess = async (user, businessId) => {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const business = await Business.findById(businessId);
  if (!business) return false;
  return business.owner.toString() === user._id.toString();
};

const validateBranchAccess = async (user, branchId) => {
  if (!user) return false;
  const branch = await Branch.findById(branchId);
  if (!branch) return false;
  if (user.role === 'admin') return true;
  return validateBusinessAccess(user, branch.business);
};

exports.getAllOrders = async (req, res) => {
  try {
    let businessQuery = {};
    if (req.user.role !== 'admin') {
      businessQuery.owner = req.user._id;
    }

    const businesses = await Business.find(businessQuery).select('_id name');
    const businessIds = businesses.map(b => b._id);

    const branches = await Branch.find({ business: { $in: businessIds } }).select('_id name business');
    const branchIds = branches.map(b => b._id);

    const orders = await Order.find({ branch: { $in: branchIds } })
      .populate({
        path: 'branch',
        select: 'name business',
        populate: { path: 'business', select: 'name' }
      })
      .sort({ createdAt: -1 });

    res.json(orders);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getBranchOrders = async (req, res) => {
  try {
    const hasAccess = await validateBranchAccess(req.user, req.params.branchId);
    if (!hasAccess) {
      return res.status(403).json({ message: 'No tienes permisos para ver los pedidos de esta sucursal' });
    }

    const orders = await Order.find({ branch: req.params.branchId })
      .sort({ createdAt: -1 });
    res.json(orders);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.updateOrderStatus = async (req, res) => {
  try {
    const existingOrder = await Order.findById(req.params.id);
    if (!existingOrder) {
      return res.status(404).json({ message: 'Pedido no encontrado' });
    }

    const hasAccess = await validateBranchAccess(req.user, existingOrder.branch);
    if (!hasAccess) {
      return res.status(403).json({ message: 'No tienes permisos para modificar este pedido' });
    }

    const ALLOWED_STATUSES = ['pending', 'confirmed', 'preparing', 'ready', 'delivered', 'cancelled'];
    const { status } = req.body;
    if (!ALLOWED_STATUSES.includes(status)) {
      return res.status(400).json({ message: 'Estado de pedido inválido' });
    }

    // Integridad financiera: impedir que clientes cancelen pedidos ya entregados o con comisión pagada
    if (req.user.role !== 'admin' && status === 'cancelled') {
      if (existingOrder.status === 'delivered' || existingOrder.commissionStatus === 'paid') {
        return res.status(403).json({
          message: 'No es posible cancelar un pedido que ya fue entregado o liquidado. Contacta al administrador.'
        });
      }
    }

    existingOrder.status = status;
    const order = await existingOrder.save();
    res.json(order);
  } catch (error) {
    res.status(400).json({ message: 'Error al actualizar el estado del pedido' });
  }
};

exports.getBusinessOrders = async (req, res) => {
  try {
    const hasAccess = await validateBusinessAccess(req.user, req.params.businessId);
    if (!hasAccess) {
      return res.status(403).json({ message: 'No tienes permisos para ver los pedidos de este negocio' });
    }

    // Primero encontrar las sucursales del negocio
    const branches = await Branch.find({ business: req.params.businessId });
    const branchIds = branches.map(b => b._id);

    const orders = await Order.find({ branch: { $in: branchIds } })
      .populate('branch', 'name')
      .sort({ createdAt: -1 });
    res.json(orders);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};
