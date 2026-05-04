// ═══════════════════════════════════════════════════════════════
//  AZUZ EDITS — Backend Server
//  Node.js + Express | Telegram Bot | Firebase Firestore
// ═══════════════════════════════════════════════════════════════

const express = require('express');
const path = require('path');
const cors = require('cors');

// ── Firebase Admin ──
const admin = require('firebase-admin');

admin.initializeApp({
  credential: admin.credential.cert({
    projectId:   process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey:  process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
  }),
});
const db = admin.firestore();

// ── Telegram Bot ──
const TelegramBot = require('node-telegram-bot-api');

const BOT_TOKEN   = process.env.BOT_TOKEN;
const ADMIN_ID    = process.env.ADMIN_ID;
const CHANNEL_ID  = process.env.CHANNEL_ID;

const bot = new TelegramBot(BOT_TOKEN, { polling: false });

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname)));

// ═══════════════════════════════════════════════════════════════
//  POST /api/submit-order
// ═══════════════════════════════════════════════════════════════
app.post('/api/submit-order', async (req, res) => {
  try {
    const order = req.body;

    const required = ['name', 'username', 'phone', 'startDate', 'package', 'contentOption', 'price'];
    for (const field of required) {
      if (!order[field]) {
        return res.status(400).json({ success: false, error: `Missing field: ${field}` });
      }
    }

    const startDate = new Date(order.startDate);
    const nextPaymentDate = new Date(startDate);
    nextPaymentDate.setMonth(nextPaymentDate.getMonth() + 1);

    const reminderDates = {
      threeDaysBefore: new Date(nextPaymentDate.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString(),
      onDueDate:       nextPaymentDate.toISOString(),
      afterDue:        new Date(nextPaymentDate.getTime() + 2 * 24 * 60 * 60 * 1000).toISOString(),
    };

    const docRef = await db.collection('orders').add({
      ...order,
      screenshotData: order.screenshotData ? '[SCREENSHOT_ATTACHED]' : null,
      paymentStatus: 'pending_review',
      nextPaymentDate: nextPaymentDate.toISOString(),
      reminderDates,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    console.log('✅ Order saved:', docRef.id);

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

    await bot.sendMessage(ADMIN_ID, adminMsg, { parse_mode: 'Markdown' });
    await bot.sendMessage(CHANNEL_ID, adminMsg, { parse_mode: 'Markdown' });

    res.json({ success: true, orderId: docRef.id });
  } catch (err) {
    console.error('❌ Submit order error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
//  GET /api/orders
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
//  POST /api/update-payment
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
// ═══════════════════════════════════════════════════════════════
async function checkPaymentReminders() {
  console.log('🔔 Checking payment reminders...');
  try {
    const now = new Date();
    const todayStr = now.toISOString().split('T')[0];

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
        reminderMsg = `⏰ Payment reminder for ${order.name}`;
      } else if (diffDays === 0 || dueDateStr === todayStr) {
        reminderKey = 'sentDueDateReminder';
        reminderMsg = `🔔 Payment due TODAY for ${order.name}`;
      } else if (diffDays < 0 && diffDays >= -2) {
        reminderKey = 'sentOverdueReminder';
        reminderMsg = `⚠️ Payment OVERDUE for ${order.name}`;
      }

      if (reminderMsg && reminderKey && !order[reminderKey]) {
        await bot.sendMessage(ADMIN_ID,
          `📊 *PAYMENT REMINDER*\nClient: ${order.name} (${order.username})\nPackage: ${order.package}\nDue: ${dueDateStr}`,
          { parse_mode: 'Markdown' }
        );

        await db.collection('orders').doc(doc.id).update({
          [reminderKey]: true,
          [`${reminderKey}At`]: now.toISOString(),
        });

        console.log(`✅ Reminder sent for order ${doc.id}`);
      }
    }
  } catch (err) {
    console.error('❌ Reminder check error:', err);
  }
}

setInterval(checkPaymentReminders, 60 * 60 * 1000);
setTimeout(checkPaymentReminders, 5000);

// ═══════════════════════════════════════════════════════════════
//  Serve index.html
// ═══════════════════════════════════════════════════════════════
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Azuz Edits server running on port ${PORT}`);
});
