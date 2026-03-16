require('dotenv').config();

const path = require('path');
const express = require('express');
const session = require('express-session');
const FileStore = require('session-file-store')(session);
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');

const { ensureDb, readDb, writeDb, findById, findOne, insert, updateById } = require('./src/db');
const { currency, slugify, makeLicenseKey, makeReference, flash, discordNotify } = require('./src/utils');

ensureDb();

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.locals.currency = currency;

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({
  store: new FileStore({ path: path.join(__dirname, 'data', 'sessions'), retries: 0 }),
  secret: process.env.SESSION_SECRET || 'black-cars-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 7 * 24 * 60 * 60 * 1000 }
}));

app.use((req, res, next) => {
  const db = readDb();
  res.locals.currentUser = req.session.user || null;
  res.locals.settings = db.settings;
  res.locals.categories = db.categories;
  res.locals.query = req.query.q || '';
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;
  res.locals.cartCount = (req.session.cart || []).reduce((sum, item) => sum + Number(item.qty || 0), 0);
  next();
});

function requireAuth(req, res, next) {
  if (!req.session.user) {
    flash(req, 'error', 'Faça login para continuar.');
    return res.redirect('/login');
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session.user || req.session.user.role !== 'admin') {
    flash(req, 'error', 'Acesso restrito.');
    return res.redirect('/');
  }
  next();
}

function getCart(req) {
  const db = readDb();
  return (req.session.cart || []).map((row) => {
    const product = db.products.find((p) => p.id === row.productId && p.visible !== false);
    if (!product) return null;
    const qty = Number(row.qty || 1);
    return { ...product, qty, lineTotal: qty * Number(product.price) };
  }).filter(Boolean);
}

function cartTotals(req) {
  const items = getCart(req);
  const total = items.reduce((sum, item) => sum + item.lineTotal, 0);
  return { items, subtotal: total, total };
}

function generateLicenses(order) {
  const db = readDb();
  const exists = db.licenses.filter((l) => l.orderId === order.id);
  if (exists.length) return exists;
  const generated = [];
  for (const item of order.items) {
    for (let i = 0; i < Number(item.qty || 1); i++) {
      const lic = {
        id: uuidv4(),
        key: makeLicenseKey(),
        productId: item.productId,
        orderId: order.id,
        userId: order.userId || null,
        customerEmail: order.email,
        serverIp: '',
        status: 'active',
        downloadUrl: item.downloadUrl || '',
        framework: item.framework || '',
        version: item.version || '',
        createdAt: new Date().toISOString()
      };
      db.licenses.push(lic);
      generated.push(lic);
    }
  }
  writeDb(db);
  return generated;
}

app.get('/', (req, res) => {
  const db = readDb();
  res.render('home', {
    title: `${db.settings.siteName} | ${db.settings.siteTagline}`,
    featuredCategories: db.categories.filter((c) => c.featured),
    featuredProducts: db.products.filter((p) => p.featured && p.visible !== false)
  });
});

app.get('/catalog', (req, res) => {
  const db = readDb();
  const q = String(req.query.q || '').trim().toLowerCase();
  const categorySlug = String(req.query.category || '').trim();
  let products = db.products.filter((p) => p.visible !== false);

  if (categorySlug) {
    const cat = db.categories.find((c) => c.slug === categorySlug);
    if (cat) products = products.filter((p) => p.categoryId === cat.id);
  }

  if (q) {
    products = products.filter((p) => [p.name, p.shortDescription, p.description, p.framework].join(' ').toLowerCase().includes(q));
  }

  res.render('catalog', { title: `Catálogo | ${db.settings.siteName}`, products });
});

app.get('/category/:slug', (req, res) => {
  const db = readDb();
  const category = db.categories.find((c) => c.slug === req.params.slug);
  if (!category) {
    flash(req, 'error', 'Categoria não encontrada.');
    return res.redirect('/');
  }
  const products = db.products.filter((p) => p.categoryId === category.id && p.visible !== false);
  res.render('category', { title: `${category.name} | ${db.settings.siteName}`, category, products });
});

app.get('/product/:slug', (req, res) => {
  const db = readDb();
  const product = db.products.find((p) => p.slug === req.params.slug && p.visible !== false);
  if (!product) {
    flash(req, 'error', 'Produto não encontrado.');
    return res.redirect('/');
  }
  const category = db.categories.find((c) => c.id === product.categoryId);
  const relatedProducts = db.products.filter((p) => p.categoryId === product.categoryId && p.id !== product.id && p.visible !== false).slice(0, 3);
  res.render('product', { title: `${product.name} | ${db.settings.siteName}`, product, category, relatedProducts });
});

app.post('/cart/add/:id', (req, res) => {
  const product = findById('products', req.params.id);
  const qty = Math.max(1, Number(req.body.qty || 1));
  if (!product || product.visible === false) {
    flash(req, 'error', 'Produto indisponível.');
    return res.redirect('/');
  }
  req.session.cart = req.session.cart || [];
  const exists = req.session.cart.find((row) => row.productId === product.id);
  if (exists) exists.qty += qty; else req.session.cart.push({ productId: product.id, qty });
  flash(req, 'success', `${product.name} adicionado ao carrinho.`);
  res.redirect('/cart');
});

app.get('/cart', (req, res) => {
  const totals = cartTotals(req);
  res.render('cart', { title: `Carrinho | ${res.locals.settings.siteName}`, ...totals, cart: totals.items });
});

app.post('/cart/update', (req, res) => {
  const id = req.body.id;
  const qty = Math.max(1, Number(req.body.qty || 1));
  req.session.cart = (req.session.cart || []).map((row) => row.productId === id ? { ...row, qty } : row);
  flash(req, 'success', 'Carrinho atualizado.');
  res.redirect('/cart');
});

app.post('/cart/remove/:id', (req, res) => {
  req.session.cart = (req.session.cart || []).filter((row) => row.productId !== req.params.id);
  flash(req, 'success', 'Item removido.');
  res.redirect('/cart');
});

app.get('/checkout', (req, res) => {
  const totals = cartTotals(req);
  if (!totals.items.length) {
    flash(req, 'error', 'Seu carrinho está vazio.');
    return res.redirect('/cart');
  }
  res.render('checkout', { title: `Checkout | ${res.locals.settings.siteName}`, ...totals, cart: totals.items });
});

app.post('/checkout', async (req, res) => {
  const totals = cartTotals(req);
  if (!totals.items.length) {
    flash(req, 'error', 'Seu carrinho está vazio.');
    return res.redirect('/cart');
  }

  const { name, email, discord, serverName, paymentMethod } = req.body;
  if (!name || !email || !paymentMethod) {
    flash(req, 'error', 'Preencha nome, e-mail e forma de pagamento.');
    return res.redirect('/checkout');
  }

  const order = {
    id: uuidv4(),
    reference: makeReference(),
    userId: req.session.user?.id || null,
    name: name.trim(),
    email: email.trim().toLowerCase(),
    discord: String(discord || '').trim(),
    serverName: String(serverName || '').trim(),
    paymentMethod,
    subtotal: totals.subtotal,
    total: totals.total,
    status: 'pending',
    items: totals.items.map((item) => ({
      productId: item.id,
      name: item.name,
      price: item.price,
      qty: item.qty,
      framework: item.framework,
      version: item.version,
      downloadUrl: item.downloadUrl
    })),
    createdAt: new Date().toISOString()
  };

  insert('orders', order);
  req.session.cart = [];
  req.session.lastOrderId = order.id;

  await discordNotify(`🛒 Novo pedido em ${res.locals.settings.siteName}\nRef: ${order.reference}\nCliente: ${order.name}\nTotal: ${currency(order.total)}`);

  flash(req, 'success', `Pedido ${order.reference} criado com sucesso.`);
  res.redirect(`/order/${order.id}`);
});

app.get('/order/:id', (req, res) => {
  const db = readDb();
  const order = db.orders.find((o) => o.id === req.params.id);
  if (!order) {
    flash(req, 'error', 'Pedido não encontrado.');
    return res.redirect('/');
  }
  const canAccess = req.session.lastOrderId === order.id || (req.session.user && (req.session.user.role === 'admin' || req.session.user.id === order.userId));
  if (!canAccess) {
    flash(req, 'error', 'Você não pode ver este pedido.');
    return res.redirect('/');
  }
  const licenses = db.licenses.filter((l) => l.orderId === order.id);
  res.render('order', { title: `Pedido ${order.reference} | ${res.locals.settings.siteName}`, order, licenses });
});

app.get('/register', (req, res) => {
  res.render('register', { title: `Criar conta | ${res.locals.settings.siteName}` });
});

app.post('/register', (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) {
    flash(req, 'error', 'Preencha todos os campos.');
    return res.redirect('/register');
  }
  const existing = findOne('users', (u) => u.email === String(email).trim().toLowerCase());
  if (existing) {
    flash(req, 'error', 'Já existe conta com esse e-mail.');
    return res.redirect('/register');
  }
  const user = {
    id: uuidv4(),
    name: name.trim(),
    email: email.trim().toLowerCase(),
    passwordHash: bcrypt.hashSync(password, 10),
    role: 'customer',
    createdAt: new Date().toISOString()
  };
  insert('users', user);

  const db = readDb();
  db.orders = db.orders.map((o) => o.email === user.email ? { ...o, userId: user.id } : o);
  db.licenses = db.licenses.map((l) => l.customerEmail === user.email ? { ...l, userId: user.id } : l);
  writeDb(db);

  req.session.user = { id: user.id, name: user.name, email: user.email, role: user.role };
  flash(req, 'success', 'Conta criada com sucesso.');
  res.redirect('/dashboard');
});

app.get('/login', (req, res) => {
  res.render('login', { title: `Entrar | ${res.locals.settings.siteName}` });
});

app.post('/login', (req, res) => {
  const { email, password } = req.body;
  const user = findOne('users', (u) => u.email === String(email || '').trim().toLowerCase());
  if (!user || !bcrypt.compareSync(String(password || ''), user.passwordHash)) {
    flash(req, 'error', 'E-mail ou senha inválidos.');
    return res.redirect('/login');
  }
  req.session.user = { id: user.id, name: user.name, email: user.email, role: user.role };
  flash(req, 'success', `Bem-vindo, ${user.name}.`);
  res.redirect(user.role === 'admin' ? '/admin' : '/dashboard');
});

app.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

app.get('/dashboard', requireAuth, (req, res) => {
  const db = readDb();
  const orders = db.orders.filter((o) => o.userId === req.session.user.id).sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt));
  const licenses = db.licenses
    .filter((l) => l.userId === req.session.user.id)
    .map((l) => ({ ...l, product: db.products.find((p) => p.id === l.productId) }))
    .sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.render('dashboard', { title: `Minha área | ${res.locals.settings.siteName}`, orders, licenses });
});

app.post('/dashboard/licenses/:id/ip', requireAuth, (req, res) => {
  const lic = findById('licenses', req.params.id);
  const serverIp = String(req.body.serverIp || '').trim();
  if (!lic || lic.userId !== req.session.user.id) {
    flash(req, 'error', 'Licença não encontrada.');
    return res.redirect('/dashboard');
  }
  if (!serverIp) {
    flash(req, 'error', 'Informe o IP do servidor.');
    return res.redirect('/dashboard');
  }
  updateById('licenses', lic.id, { serverIp });
  flash(req, 'success', 'IP vinculado com sucesso.');
  res.redirect('/dashboard');
});

app.post('/api/licenses/verify', (req, res) => {
  const db = readDb();
  const { licenseKey, serverIp } = req.body || {};
  const lic = db.licenses.find((l) => l.key === licenseKey);
  if (!lic) return res.status(404).json({ valid: false, message: 'Licença não encontrada.' });
  if (lic.status !== 'active') return res.status(403).json({ valid: false, message: 'Licença inativa.' });
  if (lic.serverIp && String(serverIp || '').trim() !== String(lic.serverIp).trim()) {
    return res.status(403).json({ valid: false, message: 'IP do servidor não autorizado.' });
  }
  const product = db.products.find((p) => p.id === lic.productId);
  res.json({
    valid: true,
    message: 'Licença válida.',
    license: { key: lic.key, serverIp: lic.serverIp, status: lic.status },
    product: product ? { name: product.name, version: product.version, framework: product.framework } : null
  });
});

app.get('/admin', requireAdmin, (req, res) => {
  const db = readDb();
  res.render('admin/dashboard', {
    title: `Admin | ${db.settings.siteName}`,
    stats: {
      products: db.products.length,
      categories: db.categories.length,
      orders: db.orders.length,
      licenses: db.licenses.length,
      pending: db.orders.filter((o) => o.status === 'pending').length,
      revenue: db.orders.filter((o) => o.status === 'paid').reduce((sum, o) => sum + Number(o.total), 0)
    }
  });
});

app.get('/admin/products', requireAdmin, (req, res) => {
  const db = readDb();
  const products = db.products.map((p) => ({ ...p, category: db.categories.find((c) => c.id === p.categoryId) }));
  res.render('admin/products', { title: `Produtos | ${db.settings.siteName}`, products });
});

app.get('/admin/products/new', requireAdmin, (req, res) => {
  const db = readDb();
  res.render('admin/product-form', { title: `Novo produto | ${db.settings.siteName}`, product: null, categories: db.categories });
});

app.post('/admin/products/new', requireAdmin, (req, res) => {
  const { name, categoryId, price, comparePrice, badge, image, shortDescription, description, framework, version, downloadUrl, featured, visible } = req.body;
  if (!name || !categoryId || !price) {
    flash(req, 'error', 'Nome, categoria e preço são obrigatórios.');
    return res.redirect('/admin/products/new');
  }
  insert('products', {
    id: uuidv4(),
    slug: slugify(name),
    categoryId, name,
    price: Number(price),
    comparePrice: Number(comparePrice || 0),
    badge: badge || 'Novo',
    image: image || '/images/product-generic.svg',
    shortDescription: shortDescription || '',
    description: description || '',
    framework: framework || 'FiveM',
    version: version || '1.0.0',
    deliveryType: 'Licença + download',
    downloadUrl: downloadUrl || '',
    featured: featured === 'on',
    visible: visible === 'on',
    createdAt: new Date().toISOString()
  });
  flash(req, 'success', 'Produto criado.');
  res.redirect('/admin/products');
});

app.get('/admin/products/:id/edit', requireAdmin, (req, res) => {
  const db = readDb();
  const product = db.products.find((p) => p.id === req.params.id);
  if (!product) {
    flash(req, 'error', 'Produto não encontrado.');
    return res.redirect('/admin/products');
  }
  res.render('admin/product-form', { title: `Editar produto | ${db.settings.siteName}`, product, categories: db.categories });
});

app.post('/admin/products/:id/edit', requireAdmin, (req, res) => {
  const product = findById('products', req.params.id);
  if (!product) {
    flash(req, 'error', 'Produto não encontrado.');
    return res.redirect('/admin/products');
  }
  const { name, categoryId, price, comparePrice, badge, image, shortDescription, description, framework, version, downloadUrl, featured, visible } = req.body;
  updateById('products', product.id, {
    slug: slugify(name),
    categoryId, name,
    price: Number(price),
    comparePrice: Number(comparePrice || 0),
    badge: badge || 'Novo',
    image: image || '/images/product-generic.svg',
    shortDescription: shortDescription || '',
    description: description || '',
    framework: framework || 'FiveM',
    version: version || '1.0.0',
    downloadUrl: downloadUrl || '',
    featured: featured === 'on',
    visible: visible === 'on'
  });
  flash(req, 'success', 'Produto atualizado.');
  res.redirect('/admin/products');
});

app.post('/admin/products/:id/delete', requireAdmin, (req, res) => {
  const db = readDb();
  db.products = db.products.filter((p) => p.id !== req.params.id);
  writeDb(db);
  flash(req, 'success', 'Produto removido.');
  res.redirect('/admin/products');
});

app.get('/admin/categories', requireAdmin, (req, res) => {
  const db = readDb();
  res.render('admin/categories', { title: `Categorias | ${db.settings.siteName}`, cats: db.categories });
});

app.post('/admin/categories/new', requireAdmin, (req, res) => {
  const { name, description, featured } = req.body;
  if (!name) {
    flash(req, 'error', 'Informe o nome da categoria.');
    return res.redirect('/admin/categories');
  }
  insert('categories', {
    id: uuidv4(),
    slug: slugify(name),
    name,
    description: description || '',
    featured: featured === 'on'
  });
  flash(req, 'success', 'Categoria criada.');
  res.redirect('/admin/categories');
});

app.post('/admin/categories/:id/delete', requireAdmin, (req, res) => {
  const db = readDb();
  if (db.products.some((p) => p.categoryId === req.params.id)) {
    flash(req, 'error', 'Existem produtos vinculados a esta categoria.');
    return res.redirect('/admin/categories');
  }
  db.categories = db.categories.filter((c) => c.id !== req.params.id);
  writeDb(db);
  flash(req, 'success', 'Categoria removida.');
  res.redirect('/admin/categories');
});

app.get('/admin/orders', requireAdmin, (req, res) => {
  const db = readDb();
  const orders = db.orders.sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.render('admin/orders', { title: `Pedidos | ${db.settings.siteName}`, orders });
});

app.post('/admin/orders/:id/status', requireAdmin, async (req, res) => {
  const db = readDb();
  const order = db.orders.find((o) => o.id === req.params.id);
  if (!order) {
    flash(req, 'error', 'Pedido não encontrado.');
    return res.redirect('/admin/orders');
  }
  order.status = req.body.status;
  writeDb(db);

  if (order.status === 'paid') {
    const licenses = generateLicenses(order);
    await discordNotify(`✅ Pedido pago: ${order.reference}\nCliente: ${order.name}\nLicenças geradas: ${licenses.length}`);
  }

  flash(req, 'success', 'Status atualizado.');
  res.redirect('/admin/orders');
});

app.get('/admin/settings', requireAdmin, (req, res) => {
  res.render('admin/settings', { title: `Configurações | ${res.locals.settings.siteName}` });
});

app.post('/admin/settings', requireAdmin, (req, res) => {
  const db = readDb();
  db.settings = {
    ...db.settings,
    siteName: req.body.siteName,
    siteTagline: req.body.siteTagline,
    supportWhatsapp: req.body.supportWhatsapp,
    supportLabel: req.body.supportLabel,
    discordInvite: req.body.discordInvite,
    heroTitle: req.body.heroTitle,
    heroDescription: req.body.heroDescription,
    footerText: req.body.footerText
  };
  writeDb(db);
  flash(req, 'success', 'Configurações atualizadas.');
  res.redirect('/admin/settings');
});

app.use((req, res) => {
  res.status(404).render('404', { title: 'Página não encontrada' });
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => {
  console.log(`Black Cars Store em http://localhost:${port}`);
});
