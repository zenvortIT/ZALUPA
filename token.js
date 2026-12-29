
const { createClient } = require("@supabase/supabase-js");
const { StreamChat } = require("stream-chat");

module.exports = async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");

    if (req.method !== "POST") {
        return res.status(405).json({
            error: "Method not allowed"
        });
    }

    try {
        const {
            SUPABASE_URL,
            SUPABASE_ANON_KEY,
            STREAM_API_KEY,
            STREAM_API_SECRET
        } = process.env;

        if (
            !SUPABASE_URL ||
            !SUPABASE_ANON_KEY ||
            !STREAM_API_KEY ||
            !STREAM_API_SECRET
        ) {
            return res.status(500).json({
                error: "Не налаштовані змінні середовища Vercel."
            });
        }

        const authorization = req.headers.authorization || "";

        if (!authorization.startsWith("Bearer ")) {
            return res.status(401).json({
                error: "Відсутній токен авторизації."
            });
        }

        const accessToken = authorization.slice(7);

        const supabase = createClient(
            SUPABASE_URL,
            SUPABASE_ANON_KEY
        );

        const { data, error } =
            await supabase.auth.getUser(accessToken);

        if (error || !data.user) {
            return res.status(401).json({
                error: "Сесія недійсна. Увійди повторно."
            });
        }

        const user = data.user;

        const stream = StreamChat.getInstance(
            STREAM_API_KEY,
            STREAM_API_SECRET
        );

        const name =
            user.user_metadata?.display_name ||
            user.email?.split("@")[0] ||
            "Користувач";

        await stream.upsertUser({
            id: user.id,
            name: name
        });

        const token = stream.createToken(user.id);

        return res.status(200).json({
            apiKey: STREAM_API_KEY,
            token: token,
            user: {
                id: user.id,
                name: name
            }
        });

    } catch (error) {
        console.error("Stream token error:", error);

        return res.status(500).json({
            error: "Помилка сервера Stream Chat."
        });
    }
};
