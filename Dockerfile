FROM python:3.11-slim
RUN apt-get update && apt-get install -y --no-install-recommends git libglib2.0-0 libgl1 && rm -rf /var/lib/apt/lists/*
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir -r /tmp/requirements.txt
WORKDIR /app
ENV TZ=Asia/Shanghai PYTHONDONTWRITEBYTECODE=1
CMD ["uvicorn","server.app:create_app","--factory","--host","0.0.0.0","--port","8080","--no-access-log"]
