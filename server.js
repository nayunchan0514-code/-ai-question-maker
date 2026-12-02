
const express = require("express");
const path = require("path");
const OpenAI = require("openai");
const multer = require("multer");

const app = express();

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const MAX_IMAGES = 20;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    files: MAX_IMAGES,
    fileSize: 10 * 1024 * 1024
  },
  fileFilter: (req, file, cb) => {
    const allowed = [
      "image/jpeg",
      "image/png",
      "image/webp"
    ];

    cb(
      allowed.includes(file.mimetype)
        ? null
        : new Error("JPG, PNG, WEBP 이미지만 올릴 수 있어요."),
      allowed.includes(file.mimetype)
    );
  }
});

// 사진을 AI에 전달할 수 있는 형식으로 변환
function toImagePart(file) {
  const dataUrl =
    `data:${file.mimetype};base64,${file.buffer.toString("base64")}`;

  return {
    type: "image_url",
    image_url: {
      url: dataUrl,
      detail: "high"
    }
  };
}

// 문제 생성 API
app.post(
  "/api/generate",
  upload.array("images", MAX_IMAGES),
  async (req, res) => {
    try {
      if (!process.env.GROQ_API_KEY) {
        return res.status(503).json({
          error: "Render에 GROQ_API_KEY를 설정해야 합니다."
        });
      }

      const material = (req.body.material || "").trim();
      const imageFiles = req.files || [];

      if (material.length < 10 && imageFiles.length === 0) {
        return res.status(400).json({
          error: "공부할 내용을 입력하거나 사진을 올려 주세요."
        });
      }

      // 문제 개수 최대 10개
      const n = Math.max(
        1,
        Math.min(10, Number(req.body.count) || 5)
      );

      const allowedTypes = [
        "객관식",
        "주관식",
        "OX",
        "혼합형"
      ];

      const allowedLevels = [
        "쉬움",
        "보통",
        "어려움"
      ];

      const selectedType = allowedTypes.includes(req.body.type)
        ? req.body.type
        : "혼합형";

      const selectedLevel = allowedLevels.includes(req.body.difficulty)
        ? req.body.difficulty
        : "보통";

      // Groq API 연결
      const client = new OpenAI({
        apiKey: process.env.GROQ_API_KEY,
        baseURL: "https://api.groq.com/openai/v1"
      });

      // 사용할 AI 모델
      const model = "qwen/qwen3.8-27b";

      // 1단계: 사진 속 글씨 인식
      let extractedText = "";

      for (let start = 0; start < imageFiles.length; start += 3) {
        const batch = imageFiles.slice(start, start + 3);

        const readPrompt = `
너는 한국어 학습자료를 정확하게 읽는 OCR 도우미야.

사진 속 내용을 최대한 정확하게 문자로 옮겨 적어 줘.

- 제목, 본문, 번호, 표, 수식, 연도, 인명을 빠뜨리지 마.
- 표는 행과 열의 관계가 보이도록 작성해.
- 흐리거나 읽을 수 없는 부분은 [판독 어려움]이라고 표시해.
- 절대로 보이지 않는 내용을 추측하지 마.
- 사진 순서를 유지해.
- 불필요한 설명은 하지 마.
`;

        const content = [
          {
            type: "text",
            text: readPrompt
          },
          ...batch.map(toImagePart)
        ];

        const read = await client.chat.completions.create({
          model,
          messages: [
            {
              role: "system",
              content: "한국어 학습자료를 정확하게 읽어. 모르는 글자는 지어내지 마."
            },
            {
              role: "user",
              content
            }
          ],
          max_tokens: 900,
          temperature: 0.2
        });

        extractedText +=
          `\n\n[사진 묶음 ${Math.floor(start / 3) + 1}]\n` +
          (read.choices[0].message.content || "");
      }

      // 2단계: 문제 생성
      const instructions = `
너는 한국어 학습 문제 출제 전문가야.

아래의 직접 입력한 글과 사진에서 읽은 글을 근거로 문제를 만들어.

[출제 규칙]
- 문제 수: ${n}
- 문제 유형: ${selectedType}
- 난이도: ${selectedLevel}
- 자료에 없는 사실은 정답으로 만들지 마.
- [판독 어려움] 부분은 문제에 사용하지 마.
- 문제와 정답이 서로 모순되지 않도록 확인해.
- 같은 사실을 반복해서 묻지 마.
- 모든 정답은 제공된 자료에서 확인할 수 있어야 해.
- 문제와 해설은 간결하게 작성해.
- 불필요한 설명은 하지 마.

결과는 반드시 JSON 객체 하나로 반환해.

형식:
{
  "title": "퀴즈 제목",
  "questions": [
    {
      "type": "객관식",
      "question": "문제 내용",
      "choices": ["선택지1", "선택지2", "선택지3", "선택지4"],
      "answer": "정답",
      "explanation": "짧은 해설"
    }
  ]
}

객관식은 선택지 4개를 만들어.
주관식은 choices를 빈 배열로 만들어.
OX 문제의 정답은 O 또는 X로 작성해.

[직접 입력한 글]
${material || "(직접 입력 없음)"}

[사진에서 읽은 글]
${extractedText || "(사진 없음)"}
`;

      const response = await client.chat.completions.create({
        model,
        max_tokens: 900,
        response_format: {
          type: "json_object"
        },
        messages: [
          {
            role: "system",
            content: "너는 정확하고 친절한 한국어 교육용 문제 출제 도우미야. JSON 형식으로만 답해. 문제와 해설은 간결하게 작성해."
          },
          {
            role: "user",
            content: instructions
          }
        ],
        temperature: 0.2
      });

      const resultText =
        response.choices[0].message.content;

      if (!resultText) {
        throw new Error("AI가 문제를 생성하지 못했습니다.");
      }

      const data = JSON.parse(resultText);

      if (!Array.isArray(data.questions)) {
        throw new Error("문제 형식이 올바르지 않습니다.");
      }

      data.questions = data.questions.slice(0, n).map((q, i) => ({
        id: `${Date.now()}-${i}`,
        type: ["객관식", "주관식", "OX"].includes(q.type)
          ? q.type
          : "주관식",
        question: String(q.question || ""),
        choices: Array.isArray(q.choices)
          ? q.choices.slice(0, 4).map(String)
          : [],
        answer: String(q.answer || ""),
        explanation: String(q.explanation || "")
      }));

      res.json(data);

    } catch (err) {
      console.error("Groq API 오류:", err);

      if (err instanceof multer.MulterError) {
        return res.status(400).json({
          error: err.code === "LIMIT_FILE_SIZE"
            ? "사진 한 장은 10MB 이하로 올려 주세요."
            : "사진은 최대 20장까지 올릴 수 있어요."
        });
      }

      res.status(500).json({
        error: err.message ||
          "사진을 읽거나 문제를 만드는 중 오류가 발생했습니다."
      });
    }
  }
);

// 업로드 오류 처리
app.use((err, req, res, next) => {
  if (err) {
    return res.status(400).json({
      error: err.message
    });
  }

  next();
});

const port = process.env.PORT || 3000;

app.listen(port, () => {
  console.log(`AI 문제 출제소 실행 중: ${port}`);
});
