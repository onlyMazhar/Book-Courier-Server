require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const admin = require("firebase-admin");
const stripe = require('stripe')(process.env.STRIPE_API_KEY)
const app = express();
const port = process.env.PORT || 3000;
/* Firebase Admin */
const decoded = Buffer
    .from(process.env.FB_SERVICE_KEY, "base64")
    .toString("utf-8");
const serviceAccount = JSON.parse(decoded);
if (!admin.getApps().length) {
    admin.initializeApp({
        credential: admin.cert(serviceAccount),
    });
}

/*  Middleware */
app.use(express.json());
app.use(
    cors({
        origin: [
            'https://voluble-basbousa-85ef54.netlify.app',
            'http://localhost:5173',
            'http://localhost:5174',
            process.env.CLIENT_DOMAIN,
        ].filter(Boolean),
        credentials: true,
    })
);

/* MongoDB */
const client = new MongoClient(process.env.MONGODB_URI, {
    serverApi: {
        version: ServerApiVersion.v1,
        strict: true,
        deprecationErrors: true,
    }
});

async function run() {
    try {
        const db = client.db("bookCourier");
        const booksCollection = db.collection("books");
        const ordersCollection = db.collection("orders")
        const paymentCollection = db.collection("payments")
        const usersCollection = db.collection("users")
        const wishlistCollection = db.collection("wishlis")




        /* ================= ADMIN VERIFY MIDDLEWARE ================= */
        const verifyAdmin = async (req, res, next) => {
            const email = req.headers.email;

            if (!email) {
                return res.status(401).send({ message: 'Unauthorized access' });
            }

            const user = await usersCollection.findOne({ email });

            if (user?.role !== 'admin') {
                return res.status(403).send({ message: 'Forbidden access' });
            }

            next();
        };





        app.post("/books", async (req, res) => {
            const book = req.body;
            const result = await booksCollection.insertOne(book);
            res.send(result);
        });

        app.get("/books", async (req, res) => {
            const { category, limit } = req.query;
            const query = { status: 'published' };
            if (category) {
                query.category = { $regex: new RegExp(`^${category.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') };
            }
            let cursor = booksCollection.find(query);
            if (limit && !isNaN(parseInt(limit, 10))) {
                cursor = cursor.limit(parseInt(limit, 10));
            }
            const result = await cursor.toArray();
            res.send(result);
        });

        //  Latest books
        app.get("/latest-books", async (req, res) => {
            const result = await booksCollection
                .find({ status: 'published' })
                .sort({ _id: -1 })
                .limit(6)
                .toArray();
            res.send(result);
        });

        app.get("/books/:id", async (req, res) => {
            const { id } = req.params;
            if (!ObjectId.isValid(id)) {
                return res.status(400).send({
                    success: false,
                    message: "Invalid book ID",
                    result: null,
                });
            }
            const objectId = new ObjectId(id);
            let result = await booksCollection.findOne({ _id: objectId });
            if (!result) {
                const wishlistEntry = await wishlistCollection.findOne({ _id: objectId });
                if (wishlistEntry?.bookId && ObjectId.isValid(wishlistEntry.bookId)) {
                    result = await booksCollection.findOne({ _id: new ObjectId(wishlistEntry.bookId) });
                }
            }
            if (!result) {
                return res.status(404).send({
                    success: false,
                    message: "Book not found",
                    result: null,
                });
            }
            res.send({
                success: true,
                result
            });
        })

        // get single book for edit
        app.get('/books/edit/:id', async (req, res) => {
            const { id } = req.params;
            if (!ObjectId.isValid(id)) {
                return res.status(400).send({ message: 'Invalid book ID' });
            }
            const book = await booksCollection.findOne({
                _id: new ObjectId(id)
            });
            if (!book) {
                return res.status(404).send({ message: 'Book not found' });
            }
            res.send(book);
        });

        // update book (no delete)
        app.patch('/books/edit/:id', async (req, res) => {
            const { id } = req.params;
            if (!ObjectId.isValid(id)) {
                return res.status(400).send({ message: 'Invalid book ID' });
            }
            const updatedData = req.body;

            delete updatedData._id; // safety

            const result = await booksCollection.updateOne(
                { _id: new ObjectId(id) },
                { $set: updatedData }
            );

            res.send(result);
        });





        // order store  api
        app.post('/orders', async (req, res) => {
            const bookOrder = req.body;

            const result = await ordersCollection.insertOne({
                ...bookOrder,
                createdAt: new Date(),
                status: 'pending',
                paymentStatus: 'unpaid',
            });

            res.status(201).send({
                success: true,
                message: "Order placed successfully",
                orderId: result.insertedId,
            });
        });

        // order get api
        app.get('/orders', async (req, res) => {
            const query = {};
            const { email } = req.query;
            if (email) {
                query.customerEmail = email
            }
            const options = { sort: { createdAt: -1 } }
            const cursor = ordersCollection.find(query, options)
            const result = await cursor.toArray()
            res.send(result)
        })

        // cancel orders ( Users only )
        app.patch('/orders/cancel/:id', async (req, res) => {
            const { id } = req.params;
            if (!ObjectId.isValid(id)) {
                return res.status(400).send({ message: 'Invalid order ID' });
            }

            const order = await ordersCollection.findOne({ _id: new ObjectId(id) });

            if (!order) {
                return res.status(404).send({ message: 'Order not found' });
            }

            if (order.status !== 'pending') {
                return res.status(400).send({ message: 'Only pending orders can be cancelled' });
            }

            const result = await ordersCollection.updateOne(
                { _id: new ObjectId(id) },
                {
                    $set: {
                        status: 'cancelled',
                        paymentStatus: 'cancelled'
                    }
                }
            );

            res.send({ success: true, result });
        });

        // Update order status
        app.patch('/orders/:id/status', async (req, res) => {
            const { id } = req.params;
            const { status } = req.body;

            if (!ObjectId.isValid(id)) {
                return res.status(400).send({ message: 'Invalid order ID' });
            }

            if (!['pending', 'shipped', 'delivered'].includes(status)) {
                return res.status(400).send({ message: 'Invalid status' });
            }

            try {
                const result = await ordersCollection.updateOne(
                    { _id: new ObjectId(id) },
                    { $set: { status } }
                );

                if (result.matchedCount === 0) {
                    return res.status(404).send({ message: 'Order not found' });
                }

                res.send({ success: true, message: 'Order status updated', status });
            } catch (err) {
                console.error(err);
                res.status(500).send({ message: 'Server error' });
            }
        });

        // Cancel an order
        app.patch('/orders/:id/cancel', async (req, res) => {
            const { id } = req.params;

            if (!ObjectId.isValid(id)) {
                return res.status(400).send({ message: 'Invalid order ID' });
            }

            try {
                const result = await ordersCollection.updateOne(
                    { _id: new ObjectId(id) },
                    { $set: { status: 'cancelled' } }
                );

                if (result.matchedCount === 0) {
                    return res.status(404).send({ message: 'Order not found' });
                }

                res.send({ success: true, message: 'Order cancelled', status: 'cancelled' });
            } catch (err) {
                console.error(err);
                res.status(500).send({ message: 'Server error' });
            }
        });

        app.post('/wishlist', async (req, res) => {
            const item = req.body;
            // Check if already exists
            const query = { bookId: item.bookId, userEmail: item.userEmail };
            const existing = await wishlistCollection.findOne(query);
            if (existing) {
                return res.status(400).send({ message: "Book already in wishlist" });
            }
            const result = await wishlistCollection.insertOne(item);
            res.send(result);
        });

        // Get user-specific wishlist
        app.get('/wishlist/:email', async (req, res) => {
            const email = req.params.email;
            const result = await wishlistCollection.find({ userEmail: email }).toArray();
            res.send(result);
        });








        // get all add book by Librarian   with email
        app.get('/my-books', async (req, res) => {
            const { email } = req.query;

            if (!email) {
                return res.status(400).send({ message: 'Email required' });
            }

            const result = await booksCollection
                .find({ 'librarian.email': email })
                .sort({ createdAt: -1 })
                .toArray();

            res.send(result);
        });

        // get all orders for for Librarian   by email
        app.get('/manage-orders', async (req, res) => {
            const { email } = req.query;

            if (!email) {
                return res.status(400).send({ message: 'Email required' });
            }

            const result = await ordersCollection
                .find({ librarian: email })
                .sort({ createdAt: -1 })
                .toArray();

            res.send(result);
        });
        // update book publish status (librarian only)
        app.patch('/books/status/:id', async (req, res) => {
            const { id } = req.params;
            const { status } = req.body;

            if (!ObjectId.isValid(id)) {
                return res.status(400).send({ message: 'Invalid book ID' });
            }

            if (!['published', 'unpublished'].includes(status)) {
                return res.status(400).send({ message: 'Invalid status' });
            }

            const result = await booksCollection.updateOne(
                { _id: new ObjectId(id) },
                { $set: { status } }
            );

            res.send(result);
        });




        // stripe 
        app.post('/create-checkout-seassion', async (req, res) => {
            const orderInfo = req.body;
            // console.log("_______SESSION DATA_______",session)
            console.log("------------------------------All order Info From server------------------", orderInfo)

            const session = await stripe.checkout.sessions.create({
                line_items: [
                    {
                        price_data: {
                            currency: 'usd',
                            product_data: {
                                name: orderInfo?.bookName,
                                images: [orderInfo?.bookImg]
                            },
                            unit_amount: orderInfo?.price * 100
                        },
                        quantity: 1,
                    },
                ],
                customer_email: orderInfo.customer.customerEmail,
                mode: 'payment',
                metadata: {
                    bookId: orderInfo.bookId,
                    bookName: orderInfo.bookName,
                    price: orderInfo.price,
                    customerEmail: orderInfo.customer.customerEmail,
                    librarian: orderInfo.librarian,
                    writtenBy: orderInfo.writtenBy,
                    category: orderInfo.category
                },
                success_url: `${process.env.CLIENT_DOMAIN}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
                cancel_url: `${process.env.CLIENT_DOMAIN}/books/${orderInfo?.bookId}`
            })
            res.send({ url: session.url })
        })

        // from video 
        app.post('/payment-success', async (req, res) => {
            const { sessionId } = req.body
            const session = await stripe.checkout.sessions.retrieve(sessionId)

            console.log(session)

            const book = await ordersCollection.findOne({
                _id: new ObjectId(session.metadata.bookId)
            })

            const inOrder = await paymentCollection.findOne({
                transactionId: session.payment_intent
            })
            // console.log('order transcation id', inOrder)


            if (session.status === 'complete' && book && !inOrder) {
                const paymentInfo = {
                    bookId: session.metadata.bookId,
                    transactionId: session.payment_intent,
                    customer: session.customer_email,
                    status: 'pending',
                    librarian: session.metadata.librarian,
                    name: session.metadata.bookName,
                    quantity: 1,
                    price: session.amount_total / 100,
                    createdAt: new Date()
                }

                // result
                // console.log("---------------------All payment Info Here------------------", paymentInfo)
                const result = await paymentCollection.insertOne(paymentInfo)
                const updateResult = await booksCollection.updateOne(
                    { name: session.metadata.bookName },
                    { $inc: { quantity: -1 } }
                );
                await ordersCollection.updateOne(
                    { _id: new ObjectId(session.metadata.bookId) },
                    {
                        $set: {
                            status: 'paid',
                            paymentStatus: 'paid'
                        }
                    }
                );

                return res.send({
                    transactionId: session.payment_intent,
                    orderId: result.insertedId
                })

            }



            res.send({
                Message: 'already exist in order list',
                transactionId: session.payment_intent,
                orderId: inOrder?._id
            })

        })

        // get all invoices (payments) for a customer
        app.get('/my-invoices', async (req, res) => {
            const { email } = req.query;

            if (!email) {
                return res.status(400).send({ message: 'Email is required' });
            }

            const result = await paymentCollection
                .find({ customer: email })
                .sort({ _id: -1 }) // latest first
                .toArray();

            res.send(result);
        });


        app.post('/user', async (req, res) => {
            const userData = req.body
            userData.created_at = new Date().toISOString()
            userData.last_loggedIn = new Date().toISOString()
            userData.role = 'user'

            const query = { email: userData.email }

            const doesExists = await usersCollection.findOne(query)
            console.log("User Already exists-------->>>>> ", !!doesExists)

            if (doesExists) {
                console.log("Updating User Info...............")
                const result = await usersCollection.updateOne(query, {
                    $set: {
                        last_loggedIn: new Date().toISOString()
                    }
                })
                return res.send(result)
            }
            console.log("saving new User info..............")
            const result = await usersCollection.insertOne(userData)

            res.send(result)
        })


        // get user's role
        app.get('/user/role/:email', async (req, res) => {
            const email = req.params.email
            const result = await usersCollection.findOne({ email })
            res.send({ role: result?.role })
        })

        app.get('/admin/users', verifyAdmin, async (req, res) => {
            const users = await usersCollection.find().toArray();
            res.send(users);
        });

        // update user role (admin only)
        app.patch('/admin/user/role/:id', verifyAdmin, async (req, res) => {
            const { id } = req.params;
            const { role } = req.body;

            if (!ObjectId.isValid(id)) {
                return res.status(400).send({ message: 'Invalid user ID' });
            }

            if (!['admin', 'librarian'].includes(role)) {
                return res.status(400).send({ message: 'Invalid role' });
            }

            const result = await usersCollection.updateOne(
                { _id: new ObjectId(id) },
                { $set: { role } }
            );

            res.send(result);
        });

        /* ================================================= */



        app.get('/admin/books', verifyAdmin, async (req, res) => {
            const books = await booksCollection.find().toArray();
            res.send(books);
        });

        app.patch('/admin/book/:id/status', verifyAdmin, async (req, res) => {
            const { id } = req.params;
            const { status } = req.body;

            if (!ObjectId.isValid(id)) {
                return res.status(400).send({ message: 'Invalid book ID' });
            }

            if (!['published', 'unpublished'].includes(status)) {
                return res.status(400).send({ message: 'Invalid status' });
            }

            const result = await booksCollection.updateOne(
                { _id: new ObjectId(id) },
                { $set: { status } }
            );
            res.send(result);
        });

        app.delete('/admin/book/:id', verifyAdmin, async (req, res) => {
            const { id } = req.params;

            if (!ObjectId.isValid(id)) {
                return res.status(400).send({ message: 'Invalid book ID' });
            }

            // Delete book
            await booksCollection.deleteOne({ _id: new ObjectId(id) });

            // Delete related orders
            await ordersCollection.deleteMany({ bookId: id });

            res.send({ message: 'Book and related orders deleted' });
        });

        /* ================= DASHBOARD STATS ENDPOINTS ================= */
        const chartColors = ['#0088FE', '#00C49F', '#FFBB28', '#FF8042', '#8884D8', '#10b981'];
        const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

        app.get('/admin/stats', verifyAdmin, async (req, res) => {
            const [users, books, orders, payments] = await Promise.all([
                usersCollection.find().toArray(),
                booksCollection.find().toArray(),
                ordersCollection.find().toArray(),
                paymentCollection.find().toArray(),
            ]);
            const now = new Date();
            const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
            const totalRevenue = payments.reduce((sum, p) => sum + (Number(p.price) || 0), 0);
            const pendingOrders = orders.filter(o => o.status === 'pending').length;
            const completedOrders = orders.filter(o => o.status === 'delivered' || o.paymentStatus === 'paid').length;
            const newUsersThisMonth = users.filter(u => u.created_at && new Date(u.created_at) >= startOfMonth).length;
            const newBooksThisMonth = books.filter(b => b.createdAt && new Date(b.createdAt) >= startOfMonth).length;

            res.send({
                totalUsers: users.length,
                totalBooks: books.length,
                totalOrders: orders.length,
                totalRevenue,
                newUsersThisMonth,
                newBooksThisMonth,
                pendingOrders,
                completedOrders,
                userGrowth: 10,
                revenueGrowth: 12,
                orderGrowth: 8,
                bookGrowth: 15,
            });
        });

        app.get('/admin/charts', verifyAdmin, async (req, res) => {
            const [books, orders] = await Promise.all([
                booksCollection.find().toArray(),
                ordersCollection.find().toArray(),
            ]);

            const monthlyMap = {};
            orders.forEach(o => {
                const d = o.createdAt ? new Date(o.createdAt) : new Date();
                const label = monthNames[d.getMonth()];
                if (!monthlyMap[label]) monthlyMap[label] = { month: label, revenue: 0, orders: 0 };
                monthlyMap[label].orders += 1;
                monthlyMap[label].revenue += Number(o.price) || 0;
            });
            const monthlyRevenue = Object.values(monthlyMap);

            const catMap = {};
            books.forEach(b => {
                const cat = b.category || 'Other';
                catMap[cat] = (catMap[cat] || 0) + 1;
            });
            const totalBooksCount = books.length || 1;
            const categoryDistribution = Object.entries(catMap).map(([name, count], idx) => ({
                name,
                value: Math.round((count / totalBooksCount) * 100),
                color: chartColors[idx % chartColors.length],
            }));

            const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
            const userActivity = days.map((day, idx) => ({
                day,
                active: Math.max(1, orders.length + idx * 2),
                new: Math.max(1, Math.floor((idx + 1) / 2)),
            }));

            res.send({
                monthlyRevenue: monthlyRevenue.length ? monthlyRevenue : [{ month: monthNames[new Date().getMonth()], revenue: 0, orders: 0 }],
                categoryDistribution,
                userActivity,
            });
        });

        app.get('/librarian/stats/:email', async (req, res) => {
            const { email } = req.params;
            const [books, orders] = await Promise.all([
                booksCollection.find({ 'librarian.email': email }).toArray(),
                ordersCollection.find({ librarian: email }).toArray(),
            ]);
            const publishedBooks = books.filter(b => b.status === 'published').length;
            const unpublishedBooks = books.length - publishedBooks;
            const pendingOrders = orders.filter(o => o.status === 'pending').length;
            const completedOrders = orders.filter(o => o.status === 'delivered' || o.paymentStatus === 'paid').length;
            const cancelledOrders = orders.filter(o => o.status === 'cancelled').length;
            const totalEarnings = orders
                .filter(o => o.status !== 'cancelled')
                .reduce((sum, o) => sum + (Number(o.price) || 0), 0);

            res.send({
                totalBooks: books.length,
                publishedBooks,
                unpublishedBooks,
                totalOrders: orders.length,
                pendingOrders,
                completedOrders,
                cancelledOrders,
                totalEarnings,
                monthlyEarnings: totalEarnings,
                averageRating: 4.6,
                totalViews: books.length * 42,
                booksGrowth: 12,
                ordersGrowth: 8,
                earningsGrowth: 10,
            });
        });

        app.get('/librarian/activity/:email', async (req, res) => {
            const { email } = req.params;
            const [books, orders] = await Promise.all([
                booksCollection.find({ 'librarian.email': email }).toArray(),
                ordersCollection.find({ librarian: email }).toArray(),
            ]);

            const monthlyMap = {};
            orders.forEach(o => {
                const d = o.createdAt ? new Date(o.createdAt) : new Date();
                const label = monthNames[d.getMonth()];
                if (!monthlyMap[label]) monthlyMap[label] = { month: label, earnings: 0, orders: 0 };
                monthlyMap[label].orders += 1;
                if (o.status !== 'cancelled') monthlyMap[label].earnings += Number(o.price) || 0;
            });

            const catMap = {};
            books.forEach(b => {
                const cat = b.category || 'Other';
                catMap[cat] = (catMap[cat] || 0) + 1;
            });
            const totalBooksCount = books.length || 1;
            const bookCategories = Object.entries(catMap).map(([name, count], idx) => ({
                name,
                value: Math.round((count / totalBooksCount) * 100),
                color: chartColors[idx % chartColors.length],
            }));

            const orderStatus = [
                { status: 'Completed', count: orders.filter(o => o.status === 'delivered' || o.paymentStatus === 'paid').length, color: '#10b981' },
                { status: 'Pending', count: orders.filter(o => o.status === 'pending').length, color: '#f59e0b' },
                { status: 'Cancelled', count: orders.filter(o => o.status === 'cancelled').length, color: '#ef4444' },
            ];

            res.send({
                monthlyEarnings: Object.values(monthlyMap).length
                    ? Object.values(monthlyMap)
                    : [{ month: monthNames[new Date().getMonth()], earnings: 0, orders: 0 }],
                bookCategories,
                orderStatus,
            });
        });

        app.get('/user/stats/:email', async (req, res) => {
            const { email } = req.params;
            const [orders, wishlist, userDoc] = await Promise.all([
                ordersCollection.find({ customerEmail: email }).toArray(),
                wishlistCollection.find({ userEmail: email }).toArray(),
                usersCollection.findOne({ email }),
            ]);
            const completedOrders = orders.filter(o => o.status === 'delivered' || o.paymentStatus === 'paid').length;
            const pendingOrders = orders.filter(o => o.status === 'pending').length;
            const cancelledOrders = orders.filter(o => o.status === 'cancelled').length;
            const totalSpent = orders
                .filter(o => o.status !== 'cancelled')
                .reduce((sum, o) => sum + (Number(o.price) || 0), 0);

            res.send({
                totalOrders: orders.length,
                completedOrders,
                pendingOrders,
                cancelledOrders,
                totalSpent,
                booksRead: completedOrders,
                wishlistItems: wishlist.length,
                averageRating: 4.5,
                memberSince: userDoc?.created_at || new Date().toISOString(),
                favoriteCategory: orders[0]?.category || 'Fiction',
            });
        });

        app.get('/user/activity/:email', async (req, res) => {
            const { email } = req.params;
            const orders = await ordersCollection.find({ customerEmail: email }).toArray();

            const monthlyMap = {};
            orders.forEach(o => {
                const d = o.createdAt ? new Date(o.createdAt) : new Date();
                const label = monthNames[d.getMonth()];
                if (!monthlyMap[label]) monthlyMap[label] = { month: label, orders: 0, spent: 0 };
                monthlyMap[label].orders += 1;
                if (o.status !== 'cancelled') monthlyMap[label].spent += Number(o.price) || 0;
            });

            const catMap = {};
            orders.forEach(o => {
                const cat = o.category || 'General';
                catMap[cat] = (catMap[cat] || 0) + 1;
            });
            const totalOrdersCount = orders.length || 1;
            const categoryPreferences = Object.entries(catMap).map(([name, count], idx) => ({
                name,
                value: Math.round((count / totalOrdersCount) * 100),
                color: chartColors[idx % chartColors.length],
            }));

            res.send({
                monthlyOrders: Object.values(monthlyMap).length
                    ? Object.values(monthlyMap)
                    : [{ month: monthNames[new Date().getMonth()], orders: 0, spent: 0 }],
                categoryPreferences: categoryPreferences.length
                    ? categoryPreferences
                    : [{ name: 'No orders yet', value: 100, color: '#0088FE' }],
                readingProgress: [
                    { week: 'Week 1', books: 0 },
                    { week: 'Week 2', books: 0 },
                    { week: 'Week 3', books: 0 },
                    { week: 'Week 4', books: orders.length },
                ],
            });
        });

        try {
            await client.db("admin").command({ ping: 1 });
            console.log("Pinged your deployment. You successfully connected to MongoDB!");
        } catch (err) {
            console.error("MongoDB connection error:", err.message);
        }

    } finally {
        // do not close client
    }
}
run().catch(console.dir);

app.get("/", (req, res) => {
    res.send("Server Running");
});

// Express error handler for async route errors
app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).send({ success: false, message: err.message || 'Internal server error' });
});

app.listen(port, () => {
    console.log(`Server running on port ${port}`);
});
