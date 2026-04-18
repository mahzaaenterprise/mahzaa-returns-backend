require('dotenv').config();
const express = require('express');
const router = express.Router();
const pool = require('./db');
const cloudinary = require('cloudinary').v2;
const { Resend } = require('resend');
const multer = require('multer');
const crypto = require('crypto');

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const resend = new Resend(process.env.RESEND_API_KEY);
const upload = multer({ storage: multer.memoryStorage() });

// Submit return request
router.post('/submit', upload.array('media', 5), async (req, res) => {
  try {
    const { order_id, customer_email, phone, reason } = req.body;

    if (!order_id || !customer_email || !reason) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'At least one image or video is required' });
    }

    // Upload files to Cloudinary
    const mediaUrls = [];
    for (const file of req.files) {
      const result = await new Promise((resolve, reject) => {
        cloudinary.uploader.upload_stream(
          { resource_type: 'auto', folder: 'mahzaa-returns' },
          (error, result) => {
            if (error) reject(error);
            else resolve(result);
          }
        ).end(file.buffer);
      });
      mediaUrls.push(result.secure_url);
    }

    // Generate token for approve/disapprove
    const token = crypto.randomBytes(32).toString('hex');

    // Save to database
    const dbResult = await pool.query(
      `INSERT INTO return_requests (order_id, customer_email, phone, reason, media_urls, token)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [order_id, customer_email, phone, reason, mediaUrls, token]
    );

    const requestId = dbResult.rows[0].id;

    // Send confirmation email to customer
    await resend.emails.send({
      from: 'returns@mahzaa.com',
      to: customer_email,
      subject: 'Return Request Received - Mahzaa',
      html: `<h2>We received your return request</h2>
             <p>Order ID: ${order_id}</p>
             <p>Reason: ${reason}</p>
             <p>We will review your request and get back to you shortly.</p>`
    });

    // Send email to admin
    const backendUrl = process.env.BACKEND_URL || 'http://localhost:3000';
    await resend.emails.send({
      from: 'returns@mahzaa.com',
      to: 'mahzaaenterprise@gmail.com',
      subject: `New Return Request #${requestId} - ${order_id}`,
      html: `<h2>New Return Request</h2>
             <p><strong>Request ID:</strong> ${requestId}</p>
             <p><strong>Order ID:</strong> ${order_id}</p>
             <p><strong>Customer Email:</strong> ${customer_email}</p>
             <p><strong>Phone:</strong> ${phone || 'Not provided'}</p>
             <p><strong>Reason:</strong> ${reason}</p>
             <p><strong>Media:</strong> ${mediaUrls.map(url => `<a href="${url}">${url}</a>`).join('<br>')}</p>
             <br>
             <a href="${backendUrl}/api/action/approve/${token}" style="background:green;color:white;padding:10px 20px;text-decoration:none;border-radius:5px;">Approve</a>
             &nbsp;&nbsp;
             <a href="${backendUrl}/api/action/disapprove/${token}" style="background:red;color:white;padding:10px 20px;text-decoration:none;border-radius:5px;">Disapprove</a>`
    });

    res.json({ success: true, message: 'Return request submitted successfully' });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Something went wrong' });
  }
});

// Approve return
router.get('/action/approve/:token', async (req, res) => {
  try {
    const { token } = req.params;
    const result = await pool.query(
      'UPDATE return_requests SET status = $1 WHERE token = $2 RETURNING *',
      ['approved', token]
    );

    if (result.rows.length === 0) {
      return res.status(404).send('Invalid token');
    }

    const request = result.rows[0];

    await resend.emails.send({
      from: 'returns@mahzaa.com',
      to: request.customer_email,
      subject: 'Your Return Request has been Approved - Mahzaa',
      html: `<h2>Your return request has been approved</h2>
             <p>Order ID: ${request.order_id}</p>
             <p>Our team will process your return manually and contact you soon.</p>`
    });

    res.send('<h2>Return request approved. Customer has been notified.</h2>');
  } catch (error) {
    console.error(error);
    res.status(500).send('Something went wrong');
  }
});

// Disapprove - show form
router.get('/action/disapprove/:token', async (req, res) => {
  const { token } = req.params;
  res.send(`
    <h2>Disapprove Return Request</h2>
    <form method="POST" action="/api/action/disapprove/${token}">
      <label>Reason for disapproval:</label><br><br>
      <textarea name="reason" rows="5" cols="50" required></textarea><br><br>
      <button type="submit" style="background:red;color:white;padding:10px 20px;">Disapprove</button>
    </form>
  `);
});

// Disapprove - submit reason
router.post('/action/disapprove/:token', express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const { token } = req.params;
    const { reason } = req.body;

    const result = await pool.query(
      'UPDATE return_requests SET status = $1, disapproval_reason = $2 WHERE token = $3 RETURNING *',
      ['disapproved', reason, token]
    );

    if (result.rows.length === 0) {
      return res.status(404).send('Invalid token');
    }

    const request = result.rows[0];

    await resend.emails.send({
      from: 'returns@mahzaa.com',
      to: request.customer_email,
      subject: 'Your Return Request has been Disapproved - Mahzaa',
      html: `<h2>Your return request has been disapproved</h2>
             <p>Order ID: ${request.order_id}</p>
             <p><strong>Reason:</strong> ${reason}</p>
             <p>If you have questions, please contact us.</p>`
    });

    res.send('<h2>Return request disapproved. Customer has been notified.</h2>');
  } catch (error) {
    console.error(error);
    res.status(500).send('Something went wrong');
  }
});

// Admin dashboard
router.get('/admin', async (req, res) => {
  const password = req.query.password;
  if (password !== process.env.ADMIN_PASSWORD) {
    return res.send(`
      <h2>Admin Login</h2>
      <form method="GET">
        <input type="password" name="password" placeholder="Enter password" required />
        <button type="submit">Login</button>
      </form>
    `);
  }

  const { status } = req.query;
  let query = 'SELECT * FROM return_requests ORDER BY created_at DESC';
  let params = [];

  if (status && status !== 'all') {
    query = 'SELECT * FROM return_requests WHERE status = $1 ORDER BY created_at DESC';
    params = [status];
  }

  const result = await pool.query(query, params);
  const requests = result.rows;

  const rows = requests.map(r => `
    <tr>
      <td>${r.id}</td>
      <td>${r.order_id}</td>
      <td>${r.customer_email}</td>
      <td>${r.reason}</td>
      <td>${r.status}</td>
      <td>${r.created_at.toLocaleDateString()}</td>
    </tr>
  `).join('');

  res.send(`
    <h2>Admin Dashboard</h2>
    <a href="?password=${password}&status=all">All</a> |
    <a href="?password=${password}&status=pending">Pending</a> |
    <a href="?password=${password}&status=approved">Approved</a> |
    <a href="?password=${password}&status=disapproved">Disapproved</a>
    <br><br>
    <table border="1" cellpadding="8">
      <tr><th>ID</th><th>Order ID</th><th>Email</th><th>Reason</th><th>Status</th><th>Date</th></tr>
      ${rows}
    </table>
  `);
});

// Verify guest order
router.post('/verify-guest', async (req, res) => {
  try {
    const { order_id, email } = req.body;

    const response = await fetch(
      `https://${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders.json?name=%23${order_id}&status=any`,
      {
        headers: {
          'X-Shopify-Access-Token': process.env.SHOPIFY_ADMIN_API_TOKEN,
          'Content-Type': 'application/json'
        }
      }
    );

    const data = await response.json();
    const order = data.orders?.[0];

    if (!order) {
      return res.json({ valid: false, message: 'Order not found.' });
    }

    if (order.email.toLowerCase() !== email.toLowerCase()) {
      return res.json({ valid: false, message: 'Email does not match this order.' });
    }

    const fulfillment = order.fulfillments?.[0];
    if (!fulfillment || fulfillment.shipment_status !== 'delivered') {
      return res.json({ valid: false, message: 'Order has not been delivered yet.' });
    }

    const deliveredAt = new Date(fulfillment.updated_at);
    const now = new Date();
    const hoursDiff = (now - deliveredAt) / (1000 * 60 * 60);

    if (hoursDiff > 24) {
      return res.json({ valid: false, message: 'Return window has expired. Returns must be requested within 24 hours of delivery.' });
    }

    res.json({ valid: true });

  } catch (error) {
    console.error(error);
    res.status(500).json({ valid: false, message: 'Something went wrong.' });
  }
});

module.exports = router;