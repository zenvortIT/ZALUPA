
require("dotenv").config();

const express = require("express");
const path = require("path");
const fs = require("fs");

const { initializeApp, cert, getApps } =
    require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");
const { createClient } = require("@supabase/supabase-js");

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const FIREBASE_SERVICE_ACCOUNT_PATH =
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH;

const STORAGE_BUCKET = "chat-files";

if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SECRET_KEY) {
    console.error("Missing Supabase environment variables.");
    process.exit(1);
}

if (!FIREBASE_SERVICE_ACCOUNT_PATH) {
    console.error("Missing Firebase service account path.");
    process.exit(1);
}

const supabaseAuth = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const supabaseStorage = createClient(
    SUPABASE_URL,
    SUPABASE_SECRET_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
);

const serviceAccountPath = path.resolve(FIREBASE_SERVICE_ACCOUNT_PATH);

if (!fs.existsSync(serviceAccountPath)) {
    console.error("Firebase service account file not found.");
    process.exit(1);
}

// Keep the service account outside the publicly served website folder.
const websiteRoot = path.resolve(__dirname) + path.sep;
if (serviceAccountPath.startsWith(websiteRoot)) {
    console.error("Move Firebase service account outside the website folder.");
    process.exit(1);
}

let serviceAccount;
try {
    serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, "utf8"));

    if (
        serviceAccount.project_id !== "zenvortsocial" ||
        !serviceAccount.private_key ||
        !serviceAccount.client_email
    ) {
        throw new Error("Invalid Firebase service account.");
    }
} catch (error) {
    console.error("Firebase credentials error:", error.message);
    process.exit(1);
}

const firebaseApp = getApps().length
    ? getApps()[0]
    : initializeApp({ credential: cert(serviceAccount) });

const firebaseAuth = getAuth(firebaseApp);
const firestore = getFirestore(firebaseApp);

async function authenticateUser(req, res, next) {
    try {
        const header = req.headers.authorization || "";
        if (!header.startsWith("Bearer ")) {
            return res.status(401).json({
                success: false,
                error: "Authorization token is required."
            });
        }

        const token = header.slice(7);
        const { data, error } = await supabaseAuth.auth.getUser(token);

        if (error || !data.user) {
            return res.status(401).json({
                success: false,
                error: "Invalid or expired session."
            });
        }

        req.user = data.user;
        next();
    } catch (error) {
        console.error("AUTH ERROR:", error.message);
        res.status(500).json({
            success: false,
            error: "Authentication failed."
        });
    }
}

async function verifyChatMembership(chatId, userId) {
    const snap = await firestore.collection("chats").doc(chatId).get();

    if (!snap.exists) return { allowed: false, error: "Chat not found." };

    const chat = snap.data();
    if (!Array.isArray(chat.members) || !chat.members.includes(userId)) {
        return { allowed: false, error: "You are not a chat member." };
    }

    return { allowed: true, chat };
}

app.get("/api/health", (req, res) => {
    res.json({
        success: true,
        server: "ZenvortSocial",
        version: "11.0",
        authentication: "Supabase",
        chatPlatform: "Firebase Firestore",
        storage: "Supabase Private Storage",
        status: "running"
    });
});

app.get("/api/auth/me", authenticateUser, (req, res) => {
    res.json({
        success: true,
        user: { id: req.user.id, email: req.user.email }
    });
});

app.post(
    "/api/firebase/custom-token",
    authenticateUser,
    async (req, res) => {
        try {
            const customToken = await firebaseAuth.createCustomToken(
                req.user.id,
                { provider: "supabase" }
            );

            res.json({
                success: true,
                customToken,
                uid: req.user.id
            });
        } catch (error) {
            console.error("CUSTOM TOKEN ERROR:", error.message);
            res.status(500).json({
                success: false,
                error: "Could not create Firebase token."
            });
        }
    }
);

app.get(
    "/api/firebase/status",
    authenticateUser,
    async (req, res) => {
        try {
            await firestore.collection("_server_check").limit(1).get();
            res.json({
                success: true,
                firebase: "connected",
                userId: req.user.id
            });
        } catch (error) {
            console.error("FIRESTORE ERROR:", error.message);
            res.status(500).json({
                success: false,
                error: "Firestore connection failed."
            });
        }
    }
);

// Create a short-lived URL only for a file attached to a message
// in a chat that the requesting user belongs to.
app.post(
    "/api/storage/signed-url",
    authenticateUser,
    async (req, res) => {
        try {
            const userId = req.user.id;
            const { chatId, filePath } = req.body || {};

            if (
                typeof chatId !== "string" ||
                typeof filePath !== "string" ||
                !chatId.trim() ||
                !filePath.trim()
            ) {
                return res.status(400).json({
                    success: false,
                    error: "Chat ID and file path are required."
                });
            }

            if (
                filePath.startsWith("/") ||
                filePath.includes("\\") ||
                filePath.includes("\0") ||
                filePath.split("/").includes("..")
            ) {
                return res.status(400).json({
                    success: false,
                    error: "Invalid file path."
                });
            }

            const parts = filePath.split("/");
            if (
                parts.length !== 3 ||
                !parts[0] ||
                parts[1] !== chatId ||
                !parts[2]
            ) {
                return res.status(400).json({
                    success: false,
                    error: "Invalid chat file path."
                });
            }

            const uploaderId = parts[0];
            const membership = await verifyChatMembership(chatId, userId);

            if (!membership.allowed) {
                return res.status(403).json({
                    success: false,
                    error: membership.error
                });
            }

            if (!membership.chat.members.includes(uploaderId)) {
                return res.status(403).json({
                    success: false,
                    error: "Uploader is not a chat member."
                });
            }

            // Confirm the exact path is referenced by a message in this chat.
            const messages = await firestore
                .collection("chats")
                .doc(chatId)
                .collection("messages")
                .where("attachment.storagePath", "==", filePath)
                .limit(1)
                .get();

            if (messages.empty) {
                return res.status(403).json({
                    success: false,
                    error: "This file is not attached to a chat message."
                });
            }

            const message = messages.docs[0].data();
            if (message.senderId !== uploaderId) {
                return res.status(403).json({
                    success: false,
                    error: "File owner does not match message sender."
                });
            }

            const { data, error } = await supabaseStorage
                .storage
                .from(STORAGE_BUCKET)
                .createSignedUrl(filePath, 300);

            if (error || !data?.signedUrl) {
                console.error("SIGNED URL ERROR:", error?.message);
                return res.status(500).json({
                    success: false,
                    error: "Could not create file access link."
                });
            }

            res.json({
                success: true,
                signedUrl: data.signedUrl,
                expiresIn: 300
            });
        } catch (error) {
            console.error("STORAGE ERROR:", error.message);
            res.status(500).json({
                success: false,
                error: "Storage operation failed."
            });
        }
    }
);

// Block private/configuration files from static access.
app.use((req, res, next) => {
    const requested = decodeURIComponent(req.path).toLowerCase();
    const blocked = [
        "/server.js",
        "/.env",
        "/package.json",
        "/package-lock.json"
    ];

    if (
        blocked.includes(requested) ||
        requested.endsWith(".json") && requested.includes("service-account")
    ) {
        return res.sendStatus(404);
    }

    next();
});

app.use(express.static(__dirname, {
    dotfiles: "deny",
    index: "index.html"
}));

app.use("/api", (req, res) => {
    res.status(404).json({
        success: false,
        error: "API endpoint not found."
    });
});

app.use((error, req, res, next) => {
    console.error("SERVER ERROR:", error.message);
    if (res.headersSent) return next(error);
    res.status(500).json({
        success: false,
        error: "Internal server error."
    });
});

app.listen(PORT, () => {
    console.log("========================================");
    console.log(" ZENVORTSOCIAL SERVER 11.0 RUNNING");
    console.log(` http://localhost:${PORT}`);
    console.log(" SUPABASE AUTH: READY");
    console.log(" FIREBASE ADMIN: READY");
    console.log(" PRIVATE STORAGE: READY");
    console.log("========================================");
});
