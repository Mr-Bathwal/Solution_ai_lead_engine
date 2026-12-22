"""The S3 raw store against an in-memory stand-in for the S3 client (boto3 is optional and not needed)."""
import gzip

import pytest

from leadengine.rawstore import S3RawStore


class ClientError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.response = {"Error": {"Code": code}}


class FakeS3:
    """Just the calls the store makes, with versions kept as a versioned bucket keeps them."""

    def __init__(self, head_error=None):
        self.objects, self.versions, self.puts, self.head_error = {}, {}, 0, head_error

    def head_object(self, Bucket, Key):
        if self.head_error:
            raise ClientError(self.head_error)
        if Key not in self.objects:
            raise ClientError("404")
        return {}

    def put_object(self, Bucket, Key, Body, **kw):
        self.puts += 1
        self.objects[Key] = (Body, kw)
        self.versions.setdefault(Key, []).append(f"v{self.puts}")

    def get_object(self, Bucket, Key):
        if Key not in self.objects:
            raise ClientError("NoSuchKey")
        body = self.objects[Key][0]

        class Stream:
            def read(self):
                return body
        return {"Body": Stream()}

    def delete_object(self, Bucket, Key, VersionId):
        self.versions[Key].remove(VersionId)
        if not self.versions[Key]:
            self.objects.pop(Key, None)

    def get_paginator(self, op):
        s3 = self

        class Pages:
            def paginate(self, Bucket, Prefix):
                if op == "list_objects_v2":
                    yield {"Contents": [{"Key": k} for k in sorted(s3.objects) if k.startswith(Prefix)]}
                else:
                    yield {"Versions": [{"Key": k, "VersionId": v} for k, vs in s3.versions.items()
                                        if k.startswith(Prefix) for v in list(vs)]}
        return Pages()


def _store(client, prefix="raw"):
    st = S3RawStore.__new__(S3RawStore)
    st.s3, st.bucket, st.prefix = client, "bucket", prefix
    return st


def test_put_get_list_and_erase_under_a_prefix():
    s3 = FakeS3()
    st = _store(s3)
    ref = st.put("नमस्ते <b>page</b>".encode(), source="upsm", url="https://x.in/search?q=नाम", content_type="text/html")
    assert st.put("नमस्ते <b>page</b>".encode(), source="upsm", url="https://x.in/search?q=नाम").key == ref.key
    assert s3.puts == 1, "an object already stored is not written again"
    body, kw = s3.objects[f"raw/{ref.key}"]
    assert gzip.decompress(body) == st.get(ref) and kw["ServerSideEncryption"] == "AES256"
    assert kw["Metadata"]["source-url"].isascii()
    assert list(st.keys_under("upsm/")) == [ref.key], "keys come back without the store's prefix"
    assert st.delete(ref.key) is True and list(st.keys_under("upsm/")) == []
    assert st.delete(ref.key) is False


def test_a_missing_object_is_file_not_found_like_the_local_store():
    st = _store(FakeS3())
    with pytest.raises(FileNotFoundError):
        st.get({"key": "upsm/ab/cd.gz"})


def test_a_refused_check_never_overwrites_the_object():
    s3 = FakeS3(head_error="403")
    with pytest.raises(ClientError):
        _store(s3).put(b"x", source="upsm", url="https://x.in/a")
    assert s3.puts == 0
