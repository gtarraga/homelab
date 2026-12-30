FROM docker.io/library/python@sha256:139b4d7d7a59d354cc889099e972f4b3e1652b71ee03209024e74c76660d8ac7
WORKDIR /backup
COPY requirements.txt .
RUN pip install --no-cache-dir --only-binary=:all: --require-hashes -r requirements.txt
ADD https://github.com/FiloSottile/age/releases/download/v1.3.2/age-v1.3.2-linux-amd64.tar.gz /tmp/age.tar.gz
RUN echo 'cbe24006683f8eb669266162894b9a522a1af52f2665fbc63a4bb032ed26ac10  /tmp/age.tar.gz' | sha256sum -c - \
    && tar xzf /tmp/age.tar.gz -C /usr/local/bin --strip-components=1 age/age \
    && rm /tmp/age.tar.gz && age --version && tar --version | grep 'GNU tar'
COPY capture.sh upload.py ./
USER 1000:1000
CMD ["python", "-IB", "/backup/upload.py"]
