const { Order } = require("../models/Order");
const { Product } = require("../models/Product");
const { BadRequestError, NotFoundError, UnauthorizedError } = require("../utils/ApiError");
const { buildPaginationMeta, getPagination } = require("../utils/pagination");
const { parseSort } = require("../utils/query");
const { incrementCouponUsage, validateCoupon } = require("./couponService");
const { calculateShippingCost } = require("./shippingService");
const {
  sendAdminNewOrderEmail,
  sendOrderConfirmationEmail,
  sendOrderStatusEmail,
} = require("./emailService");
const { getLineUnitPrice } = require("../utils/pricing");
const { verifyOrderToken } = require("../utils/orderAccess");

function matchVariant(variants, options) {
  if (!options || !Object.keys(options).length) return undefined;

  return variants.find((variant) => {
    if (!variant.options) return false;
    const variantOptions =
      variant.options instanceof Map
        ? Object.fromEntries(variant.options)
        : variant.options;

    return Object.entries(options).every(
      ([key, value]) => variantOptions[key]?.toLowerCase() === value.toLowerCase(),
    );
  });
}

function getPrimaryImage(product) {
  const images = product.images;
  if (!images) return undefined;
  if (Array.isArray(images)) {
    const primary = images.find((img) => img.isPrimary);
    return primary?.url || images[0]?.url;
  }
  return images?.primary?.url || undefined;
}

async function generateOrderNumber() {
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const prefix = `YC-${dateStr}-`;

  const lastOrder = await Order.findOne({
    orderNumber: new RegExp(`^${prefix}`),
  })
    .sort({ orderNumber: -1 })
    .select("orderNumber")
    .lean();

  let seq = 1;
  if (lastOrder?.orderNumber) {
    const match = lastOrder.orderNumber.match(/(\d+)$/);
    if (match) seq = parseInt(match[1], 10) + 1;
  }

  return `${prefix}${String(seq).padStart(4, "0")}`;
}

async function resolveLineItems(items) {
  const lineItems = [];
  let subtotal = 0;

  for (const item of items) {
    const product = await Product.findById(item.productId);
    if (!product || product.status !== "active") {
      throw new BadRequestError(`Product not available: ${item.productId}`);
    }

    const variant = matchVariant(product.variants, item.options);
    const unitPrice = getLineUnitPrice(product, variant);

    // Never accept an order line without a real price (a missing, 0 or invalid
    // price used to be charged as KES 0).
    if (!(unitPrice > 0)) {
      throw new BadRequestError(
        `"${product.title}" has no price set right now. Please contact the shop to order it.`,
      );
    }

    const availableStock = variant?.stock ?? product.stock;

    if (availableStock < item.quantity) {
      throw new BadRequestError(
        `Insufficient stock for "${product.title}". Available: ${availableStock}`,
      );
    }

    const lineTotal = unitPrice * item.quantity;
    subtotal += lineTotal;

    const variantIndex =
      variant !== undefined ? product.variants.indexOf(variant) : undefined;

    lineItems.push({
      orderItem: {
        productId: product._id,
        title: product.title,
        slug: product.slug,
        sku: variant?.sku || product.sku,
        image: getPrimaryImage(product),
        price: unitPrice,
        quantity: item.quantity,
        options: item.options,
      },
      stockUpdates: [
        {
          productId: product._id.toString(),
          variantIndex: variantIndex !== undefined && variantIndex >= 0 ? variantIndex : undefined,
          quantity: item.quantity,
        },
      ],
    });
  }

  return { lineItems, subtotal };
}

async function applyStockUpdates(stockUpdates) {
  for (const update of stockUpdates) {
    const product = await Product.findById(update.productId);
    if (!product) continue;

    if (update.variantIndex !== undefined) {
      const variant = product.variants[update.variantIndex];
      if (variant) {
        variant.stock = Math.max(0, (variant.stock ?? 0) - update.quantity);
      }
    } else {
      product.stock = Math.max(0, product.stock - update.quantity);
    }

    await product.save();
  }
}

async function createOrder(input, customerId, customerEmail) {
  const { lineItems, subtotal } = await resolveLineItems(input.items);

  let discount = 0;
  let couponId;
  let couponCode;

  if (input.couponCode) {
    const couponResult = await validateCoupon({
      code: input.couponCode,
      subtotal,
    });
    discount = couponResult.discount;
    couponId = couponResult.couponId;
    couponCode = couponResult.couponCode;
  }

  const region = input.shippingRegion || input.county || input.city;
  const shipping = await calculateShippingCost(subtotal, region);
  const total = Math.max(0, subtotal + shipping - discount);

  const orderNumber = await generateOrderNumber();

  const order = await Order.create({
    orderNumber,
    customer: customerId || undefined,
    customerName: input.customerName,
    email: (customerEmail || input.email).toLowerCase(),
    phone: input.phone,
    address: input.address,
    city: input.city,
    county: input.county,
    postalCode: input.postalCode,
    items: lineItems.map((li) => li.orderItem),
    subtotal,
    shipping,
    discount,
    total,
    couponCode,
    couponId,
    paymentMethod: input.paymentMethod,
    paymentStatus: "pending",
    orderStatus: "pending",
    notes: input.notes,
  });

  const allStockUpdates = lineItems.flatMap((li) => li.stockUpdates);
  await applyStockUpdates(allStockUpdates);

  if (couponId) {
    await incrementCouponUsage(couponId);
  }

  // Email the customer and the shop owner. Awaited: on serverless the process can
  // stop right after the response, which silently dropped fire-and-forget sends.
  // Failures are logged but never fail the order.
  const placed = order.toObject();
  const notifications = await Promise.allSettled([
    sendOrderConfirmationEmail(placed),
    sendAdminNewOrderEmail(placed),
  ]);
  notifications.forEach((result, index) => {
    if (result.status === "rejected") {
      const label = index === 0 ? "customer confirmation" : "owner alert";
      console.error(`Order ${placed.orderNumber}: ${label} email failed:`, result.reason?.message);
    }
  });

  return placed;
}

async function getOrderByNumber(orderNumber) {
  const order = await Order.findOne({ orderNumber })
    .populate("customer", "name email phone")
    .lean();

  if (!order) throw new NotFoundError("Order not found");
  return order;
}

async function trackOrder(orderNumber, { email, token }) {
  const notFound = () =>
    new NotFoundError("Order not found. Check order number and email.");
  const filter = { orderNumber };

  if (token) {
    // An emailed link: valid only for the order it was issued for.
    let issuedFor;
    try {
      issuedFor = verifyOrderToken(token);
    } catch {
      throw notFound();
    }
    if (issuedFor !== orderNumber) throw notFound();
  } else {
    filter.email = email.toLowerCase();
  }

  const order = await Order.findOne(filter)
    .select(
      "orderNumber orderStatus paymentStatus paymentMethod trackingNumber items subtotal shipping discount total customerName email phone address city county createdAt updatedAt",
    )
    .lean();

  if (!order) throw notFound();

  return order;
}

/** Orders placed with an email address, newest first (for the "send my order numbers" email). */
async function findOrdersByEmail(email) {
  return Order.find({ email: email.toLowerCase() })
    .sort({ createdAt: -1 })
    .limit(10)
    .select("orderNumber orderStatus total createdAt")
    .lean();
}

/**
 * A customer's orders. Orders placed while logged in always count. Orders placed as a
 * guest with the same email only count once the account's email is verified, otherwise
 * anyone could sign up with someone else's address and read their orders.
 */
async function getUserOrders(userId, userEmail, query, emailVerified = false) {
  const { page, limit, skip } = getPagination(query);
  const filter = emailVerified
    ? { $or: [{ customer: userId }, { email: userEmail.toLowerCase() }] }
    : { customer: userId };

  const [items, total] = await Promise.all([
    Order.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Order.countDocuments(filter),
  ]);

  return { items, meta: buildPaginationMeta(total, page, limit) };
}

function buildAdminOrderFilter(query) {
  const filter = {};

  if (query.orderStatus) filter.orderStatus = query.orderStatus;
  if (query.paymentStatus) filter.paymentStatus = query.paymentStatus;
  if (query.paymentMethod) filter.paymentMethod = query.paymentMethod;

  if (query.from || query.to) {
    filter.createdAt = {};
    if (query.from) filter.createdAt.$gte = query.from;
    if (query.to) filter.createdAt.$lte = query.to;
  }

  if (query.q) {
    filter.$or = [
      { orderNumber: { $regex: query.q, $options: "i" } },
      { customerName: { $regex: query.q, $options: "i" } },
      { email: { $regex: query.q, $options: "i" } },
      { phone: { $regex: query.q, $options: "i" } },
    ];
  }

  return filter;
}

async function listAdminOrders(query) {
  const { page, limit, skip } = getPagination(query);
  const filter = buildAdminOrderFilter(query);
  const sort = parseSort(query.sort, { createdAt: -1 });

  const [items, total] = await Promise.all([
    Order.find(filter)
      .populate("customer", "name email phone")
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean(),
    Order.countDocuments(filter),
  ]);

  return { items, meta: buildPaginationMeta(total, page, limit) };
}

async function getAdminOrderById(id) {
  const order = await Order.findById(id)
    .populate("customer", "name email phone status")
    .populate("couponId", "code discountType discountValue")
    .lean();

  if (!order) throw new NotFoundError("Order not found");
  return order;
}

async function updateOrderStatus(id, input) {
  const order = await Order.findById(id);
  if (!order) throw new NotFoundError("Order not found");

  const previousStatus = order.orderStatus;

  if (input.orderStatus) order.orderStatus = input.orderStatus;
  if (input.paymentStatus) order.paymentStatus = input.paymentStatus;
  if (input.trackingNumber !== undefined) order.trackingNumber = input.trackingNumber;
  if (input.mpesaReceiptNumber !== undefined) {
    order.mpesaReceiptNumber = input.mpesaReceiptNumber;
  }
  if (input.notes !== undefined) order.notes = input.notes;

  await order.save();

  const updatedOrder = await Order.findById(order._id)
    .populate("customer", "name email phone")
    .lean();

  if (input.orderStatus && input.orderStatus !== previousStatus) {
    sendOrderStatusEmail(updatedOrder, input.orderStatus).catch((err) =>
      console.error("Failed to send order status email:", err.message),
    );
  }

  return updatedOrder;
}

async function assertOrderBelongsToUser(orderId, userId) {
  const order = await Order.findById(orderId);
  if (!order) throw new NotFoundError("Order not found");

  if (!order.customer || order.customer.toString() !== userId) {
    throw new UnauthorizedError("You do not have access to this order");
  }

  return order;
}

module.exports = {
  resolveLineItems,
  createOrder,
  getOrderByNumber,
  trackOrder,
  findOrdersByEmail,
  getUserOrders,
  listAdminOrders,
  getAdminOrderById,
  updateOrderStatus,
  assertOrderBelongsToUser,
};
