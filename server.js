require('dotenv').config();
const express = require('express');
const sqlite3 = require('sqlite3');
const { open } = require('sqlite');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const Razorpay = require('razorpay');
const { PDFDocument } = require('pdf-lib');

const app = express();
const PORT = process.env.PORT || 5000;

// Ensure uploads directory exists
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);

// Security Middlewares
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());

// Razorpay Instance
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

// Track Print Agent Heartbeat
let lastAgentPing = 0;

// Database Initialization
let db;
(async () => {
  db = await open({
    filename: path.join(__dirname, 'printshop.db'),
    driver: sqlite3.Database,
  });

  await db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT UNIQUE,
      customer_name TEXT,
      file_name TEXT,
      stored_file TEXT,
      file_type TEXT,
      color_mode TEXT,
      copies INTEGER,
      pages INTEGER,
      total_amount REAL,
      payment_method TEXT,
      payment_status TEXT DEFAULT 'PENDING',
      razorpay_order_id TEXT,
      razorpay_payment_id TEXT,
      print_status TEXT DEFAULT 'WAITING_PAYMENT',
      is_printed INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Default Pricing: B&W = ₹10, Colour = ₹20
  await db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('bw_price', '10')`);
  await db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('color_price', '20')`);
})();

// Razorpay Webhook (Must be before express.json() to verify raw body signature)
app.post('/api/webhook/razorpay', express.raw({ type: 'application/json' }), async (req, res) => {
  const signature = req.headers['x-razorpay-signature'];
  const expectedSignature = crypto
    .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET || '')
    .update(req.body)
    .digest('hex');

  if (signature !== expectedSignature) {
    return res.status(400).json({ error: 'Invalid webhook signature' });
  }

  const event = JSON.parse(req.body.toString());
  if (event.event === 'payment.captured' || event.event === 'order.paid') {
    const payment = event.payload.payment.entity;
    const rzpOrderId = payment.order_id;

    await db.run(
      `UPDATE orders 
       SET payment_status = 'PAID', 
           razorpay_payment_id = ?, 
           print_status = CASE WHEN print_status = 'WAITING_PAYMENT' THEN 'PENDING' ELSE print_status END
       WHERE razorpay_order_id = ?`,
      [payment.id, rzpOrderId]
    );
  }
  res.json({ status: 'ok' });
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Rate Limiting
const apiLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 200 });
app.use('/api/', apiLimiter);

// File Upload Validation (PDF, JPG, PNG only, max 25MB)
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['application/pdf', 'image/jpeg', 'image/png'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('केवल PDF, JPG, और PNG फाइलें ही मान्य हैं (Only PDF, JPG, PNG allowed)'));
  },
});

// Middleware: Admin Auth
function verifyAdmin(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.admin = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    res.status(403).json({ error: 'Invalid token' });
  }
}

// Middleware: Windows Print Agent Auth
function verifyAgent(req, res, next) {
  const key = req.headers['x-agent-key'];
  if (key !== process.env.AGENT_API_KEY) {
    return res.status(401).json({ error: 'Unauthorized Print Agent' });
  }
  lastAgentPing = Date.now();
  next();
}

// ================= PUBLIC CUSTOMER APIs =================

// 1. Get Current Prices
app.get('/api/prices', async (req, res) => {
  const rows = await db.all(`SELECT * FROM settings`);
  const prices = {};
  rows.forEach((r) => (prices[r.key] = Number(r.value)));
  res.json({
    bw_price: prices.bw_price || 10,
    color_price: prices.color_price || 20,
    razorpay_key: process.env.RAZORPAY_KEY_ID,
  });
});

// 2. Upload File & Auto-detect PDF Page Count
app.post('/api/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    let detectedPages = 1;
    if (req.file.mimetype === 'application/pdf') {
      const pdfBytes = fs.readFileSync(req.file.path);
      const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
      detectedPages = pdfDoc.getPageCount();
    }
    res.json({
      stored_file: req.file.filename,
      original_name: req.file.originalname,
      file_type: req.file.mimetype,
      detected_pages: detectedPages,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Create Order (Online UPI/QR or Cash)
app.post('/api/orders', async (req, res) => {
  try {
    const { customer_name, stored_file, original_name, file_type, color_mode, copies, pages, payment_method } = req.body;

    if (!stored_file || !fs.existsSync(path.join(uploadDir, stored_file))) {
      return res.status(400).json({ error: 'Uploaded file not found' });
    }

    const bwRow = await db.get(`SELECT value FROM settings WHERE key = 'bw_price'`);
    const colRow = await db.get(`SELECT value FROM settings WHERE key = 'color_price'`);
    const rate = color_mode === 'COLOR' ? Number(colRow.value) : Number(bwRow.value);

    const numCopies = Math.max(1, parseInt(copies) || 1);
    const numPages = Math.max(1, parseInt(pages) || 1);
    const totalAmount = rate * numCopies * numPages;

    const orderId = 'ORD-' + Math.floor(100000 + Math.random() * 900000);

    if (payment_method === 'ONLINE') {
      const rzpOrder = await razorpay.orders.create({
        amount: Math.round(totalAmount * 100),
        currency: 'INR',
        receipt: orderId,
      });

      await db.run(
        `INSERT INTO orders (order_id, customer_name, file_name, stored_file, file_type, color_mode, copies, pages, total_amount, payment_method, payment_status, razorpay_order_id, print_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ONLINE', 'PENDING', ?, 'WAITING_PAYMENT')`,
        [orderId, customer_name || 'Customer', original_name, stored_file, file_type, color_mode, numCopies, numPages, totalAmount, rzpOrder.id]
      );

      return res.json({
        order_id: orderId,
        total_amount: totalAmount,
        payment_method: 'ONLINE',
        razorpay_order_id: rzpOrder.id,
        razorpay_key: process.env.RAZORPAY_KEY_ID,
      });
    } else {
      await db.run(
        `INSERT INTO orders (order_id, customer_name, file_name, stored_file, file_type, color_mode, copies, pages, total_amount, payment_method, payment_status, print_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'CASH', 'UNPAID_CASH', 'AWAITING_CASH_PIN')`,
        [orderId, customer_name || 'Customer', original_name, stored_file, file_type, color_mode, numCopies, numPages, totalAmount]
      );

      return res.json({
        order_id: orderId,
        total_amount: totalAmount,
        payment_method: 'CASH',
        message: 'Cash order created. Ask shopkeeper to authorize via PIN.',
      });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Client-side Fallback Payment Verification
app.post('/api/orders/verify-payment', async (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
  const generatedSignature = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET || '')
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');

  if (generatedSignature !== razorpay_signature) {
    return res.status(400).json({ error: 'Payment verification failed!' });
  }

  await db.run(
    `UPDATE orders 
     SET payment_status = 'PAID', 
         razorpay_payment_id = ?, 
         print_status = CASE WHEN print_status = 'WAITING_PAYMENT' THEN 'PENDING' ELSE print_status END
     WHERE razorpay_order_id = ?`,
    [razorpay_payment_id, razorpay_order_id]
  );

  res.json({ success: true });
});

// 5. Track Order Status
app.get('/api/orders/:orderId', async (req, res) => {
  const order = await db.get(
    `SELECT order_id, customer_name, file_name, color_mode, copies, pages, total_amount, payment_method, payment_status, print_status, created_at 
     FROM orders WHERE order_id = ?`,
    [req.params.orderId.toUpperCase()]
  );
  if (!order) return res.status(404).json({ error: 'Order not found' });
  res.json(order);
});

// ================= ADMIN APIs =================

app.post('/api/admin/login', (req, res) => {
  const { password } = req.body;
  if (password !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'गलत पासवर्ड (Invalid Password)' });
  }
  const token = jwt.sign({ role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '12h' });
  res.json({ token });
});

app.get('/api/admin/dashboard', verifyAdmin, async (req, res) => {
  const orders = await db.all(`SELECT * FROM orders ORDER BY id DESC LIMIT 100`);
  const stats = await db.get(`
    SELECT 
      COUNT(*) as total_orders,
      COALESCE(SUM(CASE WHEN date(created_at, 'localtime') = date('now', 'localtime') AND payment_status = 'PAID' THEN total_amount ELSE 0 END), 0) as today_sales,
      COALESCE(SUM(CASE WHEN payment_method = 'ONLINE' AND payment_status = 'PAID' THEN total_amount ELSE 0 END), 0) as online_sales,
      COALESCE(SUM(CASE WHEN payment_method = 'CASH' AND payment_status = 'PAID' THEN total_amount ELSE 0 END), 0) as cash_sales,
      SUM(CASE WHEN print_status IN ('PENDING', 'PRINTING', 'AWAITING_CASH_PIN') THEN 1 ELSE 0 END) as pending_orders,
      SUM(CASE WHEN print_status = 'COMPLETED' THEN 1 ELSE 0 END) as completed_orders
    FROM orders
  `);

  const prices = await db.all(`SELECT * FROM settings`);
  const priceMap = {};
  prices.forEach((p) => (priceMap[p.key] = Number(p.value)));

  const printerOnline = Date.now() - lastAgentPing < 15000;

  res.json({ stats, orders, prices: priceMap, printerOnline });
});

// Authorize Cash Order via Secure Server-Side PIN
app.post('/api/admin/authorize-cash', verifyAdmin, async (req, res) => {
  const { order_id, pin } = req.body;
  if (String(pin) !== String(process.env.CASH_AUTH_PIN)) {
    return res.status(403).json({ error: 'गलत एडमिन PIN! (Invalid Admin PIN)' });
  }
  await db.run(
    `UPDATE orders SET payment_status = 'PAID', print_status = 'PENDING' WHERE order_id = ? AND payment_method = 'CASH'`,
    [order_id]
  );
  res.json({ success: true });
});

// Update Prices
app.post('/api/admin/prices', verifyAdmin, async (req, res) => {
  const { bw_price, color_price } = req.body;
  await db.run(`UPDATE settings SET value = ? WHERE key = 'bw_price'`, [String(bw_price)]);
  await db.run(`UPDATE settings SET value = ? WHERE key = 'color_price'`, [String(color_price)]);
  res.json({ success: true });
});

// Retry or Cancel Print Job
app.post('/api/admin/order-action', verifyAdmin, async (req, res) => {
  const { order_id, action } = req.body;
  if (action === 'RETRY') {
    await db.run(`UPDATE orders SET print_status = 'PENDING', is_printed = 0 WHERE order_id = ?`, [order_id]);
  } else if (action === 'CANCEL') {
    await db.run(`UPDATE orders SET print_status = 'CANCELLED' WHERE order_id = ?`, [order_id]);
  }
  res.json({ success: true });
});

// View/Download Customer File (Admin Only)
app.get('/api/admin/file/:filename', verifyAdmin, (req, res) => {
  const filePath = path.join(uploadDir, path.basename(req.params.filename));
  if (!fs.existsSync(filePath)) return res.status(404).send('File not found');
  res.sendFile(filePath);
});

// Export CSV Report
app.get('/api/admin/report', verifyAdmin, async (req, res) => {
  const orders = await db.all(`SELECT order_id, customer_name, file_name, color_mode, copies, pages, total_amount, payment_method, payment_status, print_status, created_at FROM orders ORDER BY id DESC`);
  const header = 'OrderID,Customer,File,Mode,Copies,Pages,Amount,PaymentMethod,PaymentStatus,PrintStatus,Date\n';
  const rows = orders
    .map((o) => `${o.order_id},"${o.customer_name}","${o.file_name}",${o.color_mode},${o.copies},${o.pages},${o.total_amount},${o.payment_method},${o.payment_status},${o.print_status},${o.created_at}`)
    .join('\n');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="qr-print-shop-report.csv"');
  res.send(header + rows);
});

// ================= WINDOWS 11 PRINT AGENT APIs =================

app.get('/api/agent/next-job', verifyAgent, async (req, res) => {
  const job = await db.get(
    `SELECT * FROM orders 
     WHERE payment_status = 'PAID' AND print_status = 'PENDING' AND is_printed = 0 
     ORDER BY id ASC LIMIT 1`
  );

  if (!job) return res.json({ job: null });

  await db.run(`UPDATE orders SET print_status = 'PRINTING', is_printed = 1 WHERE id = ?`, [job.id]);
  res.json({ job });
});

app.get('/api/agent/download/:filename', verifyAgent, (req, res) => {
  const filePath = path.join(uploadDir, path.basename(req.params.filename));
  if (!fs.existsSync(filePath)) return res.status(404).send('File missing');
  res.sendFile(filePath);
});

app.post('/api/agent/job-status', verifyAgent, async (req, res) => {
  const { order_id, status } = req.body;
  await db.run(`UPDATE orders SET print_status = ? WHERE order_id = ?`, [status, order_id]);
  res.json({ success: true });
});

app.listen(PORT, () => console.log(`QR Print Shop Server running on http://localhost:${PORT}`));
