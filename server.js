// ═══════════════════════════════════════════════════════════════
//  AZUZ EDITS — Backend Server
//  Node.js + Express | Telegram Bot | Firebase Firestore
// ═══════════════════════════════════════════════════════════════

const express = require('express');
const path = require('path');
const cors = require('cors');

// ── Firebase Admin ──
const admin = require('firebase-admin');
// REPLACE with your Firebase service account JSON path:
const serviceAccount = require('./firebase-service-account.json');

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});
const db = admin.firestore();

// ── Telegram Bot ──
const TelegramBot = require('node-telegram-bot-api');

// FILL IN your values:
const BOT_TOKEN   = process.env.BOT_TOKEN   || 'YOUR_BOT_TOKEN_HERE';
const ADMIN_ID    = process.env.ADMIN_ID    || 'YOUR_TELEGRAM_USER_ID';   // your personal Telegram numeric ID
const CHANNEL_ID  = process.env.CHANNEL_ID  || 'YOUR_CHANNEL_OR_GROUP_ID'; // e.g. -1001234567890

const bot = new TelegramBot(BOT_TOKEN, { polling: false });

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname)));

// ═══════════════════════════════════════════════════════════════
//  POST /api/submit-order
//  Receives order from Mini App, saves to Firestore, notifies via bot
// ═══════════════════════════════════════════════════════════════
app.post('/api/submit-order', async (req, res) => {
  try {
    const order = req.body;

    // ── 1. Validate required fields ──
    const required = ['name', 'username', 'phone', 'startDate', 'package', 'contentOption', 'price'];
    for (const field of required) {
      if (!order[field]) {
        return res.status(400).json({ success: false, error: `Missing field: ${field}` });
      }
    }

    // ── 2. Calculate payment reminder dates ──
    const startDate = new Date(order.startDate);
    const nextPaymentDate = new Date(startDate);
    nextPaymentDate.setMonth(nextPaymentDate.getMonth() + 1);

    const reminderDates = {
      threeDaysBefore: new Date(nextPaymentDate.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString(),
      onDueDate:       nextPaymentDate.toISOString(),
      afterDue:        new Date(nextPaymentDate.getTime() + 2 * 24 * 60 * 60 * 1000).toISOString(),
    };

    // ── 3. Save to Firestore ──
    const docRef = await db.collection('orders').add({
      ...order,
      screenshotData: order.screenshotData ? '[SCREENSHOT_ATTACHED]' : null, // don't store base64 in Firestore
      paymentStatus: 'pending_review',
      nextPaymentDate: nextPaymentDate.toISOString(),
      reminderDates,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    console.log('✅ Order saved:', docRef.id);

    // ── 4. Build Telegram notification message ──
    const contentLabel = order.contentOption === 'with' ? '📦 With Content' : '🎞️ Without Content';
    const depositAmt = Math.ceil(order.price / 2).toLocaleString();

    const adminMsg = `
🆕 *NEW ORDER RECEIVED!*

👤 *Client:* ${order.name}
📲 *Telegram:* ${order.username}
📞 *Phone:* ${order.phone}

📦 *Package:* ${order.package}
🎬 *Content:* ${contentLabel}
💵 *Total Price:* ${order.price.toLocaleString()} ETB
💳 *Deposit (50%):* ${depositAmt} ETB

📅 *Start Date:* ${order.startDate}
🔔 *Next Payment Due:* ${nextPaymentDate.toLocaleDateString('en-GB')}

🆔 *Order ID:* \`${docRef.id}\`
📸 *Screenshot:* ${order.screenshotData ? '✅ Attached' : '❌ Not provided'}

_Order submitted at ${new Date().toLocaleString('en-GB')}_
    `.trim();

    // ── 5. Send to admin personal chat ──
    await bot.sendMessage(ADMIN_ID, adminMsg, { parse_mode: 'Markdown' });

    // ── 6. Send to channel/group ──
    await bot.sendMessage(CHANNEL_ID, adminMsg, { parse_mode: 'Markdown' });

    // ── 7. Welcome message to client (if they started bot) ──
    // This works only if the client has started your bot
    // It's optional — skip if you don't need it
    /*
    try {
      await bot.sendMessage(order.telegramUserId, `
✅ Hi ${order.name}! Your order for *${order.package}* has been received.
We'll review your payment and confirm within 24 hours.
Questions? Message us at @La_musema
      `.trim(), { parse_mode: 'Markdown' });
    } catch (e) { /* client hasn't started bot */ /*}
    */

    res.json({ success: true, orderId: docRef.id });
  } catch (err) {
    console.error('❌ Submit order error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
//  GET /api/orders — Admin: list all orders
// ═══════════════════════════════════════════════════════════════
app.get('/api/orders', async (req, res) => {
  try {
    const snapshot = await db.collection('orders').orderBy('createdAt', 'desc').limit(50).get();
    const orders = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json({ success: true, orders });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
//  POST /api/update-payment — Mark payment as confirmed
// ═══════════════════════════════════════════════════════════════
app.post('/api/update-payment', async (req, res) => {
  try {
    const { orderId, status } = req.body;
    await db.collection('orders').doc(orderId).update({
      paymentStatus: status,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
//  🔔 PAYMENT REMINDER SYSTEM
//  Checks every hour for due reminders and sends Telegram messages
// ═══════════════════════════════════════════════════════════════
async function checkPaymentReminders() {
  console.log('🔔 Checking payment reminders...');
  try {
    const now = new Date();
    const todayStr = now.toISOString().split('T')[0]; // "2025-07-15"

    const snapshot = await db.collection('orders')
      .where('paymentStatus', 'in', ['pending_review', 'confirmed', 'active'])
      .get();

    for (const doc of snapshot.docs) {
      const order = doc.data();
      if (!order.username || !order.nextPaymentDate) continue;

      const dueDate = new Date(order.nextPaymentDate);
      const dueDateStr = dueDate.toISOString().split('T')[0];
      const diffDays = Math.ceil((dueDate - now) / (1000 * 60 * 60 * 24));

      let reminderMsg = null;
      let reminderKey = null;

      if (diffDays === 3) {
        reminderKey = 'sent3DayReminder';
        reminderMsg = `⏰ Hi ${order.name}! Your monthly payment for *${order.package}* is due in 3 days (${dueDateStr}).\n\nAmount: *${order.price.toLocaleString()} ETB*\n\nPlease prepare your payment. 🙏`;
      } else if (diffDays === 0 || dueDateStr === todayStr) {
        reminderKey = 'sentDueDateReminder';
        reminderMsg = `🔔 Hi ${order.name}! Your monthly payment for *${order.package}* is due *TODAY*.\n\nAmount: *${order.price.toLocaleString()} ETB*\n\nPlease send payment to:\n• CBE: 1000433843979\n• Telebirr: 0942177431\n\nName: Abdulaziz Musema`;
      } else if (diffDays < 0 && diffDays >= -2) {
        reminderKey = 'sentOverdueReminder';
        reminderMsg = `⚠️ Hi ${order.name}! Your payment for *${order.package}* is *OVERDUE* by ${Math.abs(diffDays)} day(s).\n\nAmount: *${order.price.toLocaleString()} ETB*\n\nPlease complete payment to avoid service pause.\n\nCBE: 1000433843979 | Telebirr: 0942177431`;
      }

      // Only send if not already sent this cycle
      if (reminderMsg && reminderKey && !order[reminderKey]) {
        // Send to admin
        await bot.sendMessage(ADMIN_ID,
          `📊 *PAYMENT REMINDER SENT*\nClient: ${order.name} (${order.username})\nPackage: ${order.package}\nDue: ${dueDateStr}`,
          { parse_mode: 'Markdown' }
        );

        // Mark as sent in Firestore
        await db.collection('orders').doc(doc.id).update({
          [reminderKey]: true,
          [`${reminderKey}At`]: now.toISOString(),
        });

        console.log(`✅ Reminder sent for order ${doc.id} (${reminderKey})`);
      }
    }
  } catch (err) {
    console.error('❌ Reminder check error:', err);
  }
}

// Run reminder check every hour
setInterval(checkPaymentReminders, 60 * 60 * 1000);
// Also run immediately on startup (after 5s delay)
setTimeout(checkPaymentReminders, 5000);

// ═══════════════════════════════════════════════════════════════
//  Serve index.html for all routes (SPA fallback)
// ═══════════════════════════════════════════════════════════════
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ── START ──
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Azuz Edits server running on port ${PORT}`);
  console.log(`🌐 Open: http://localhost:${PORT}`);
});
