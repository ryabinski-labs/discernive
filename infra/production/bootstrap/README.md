# Production State Backend Bootstrap

This independent bootstrap root uses Terraform's local backend only long
enough to create the S3 and DynamoDB backend used by `..`. Do not commit its
local `terraform.tfstate`; it is ignored by the repository.

It creates a private S3 state bucket with public access blocked, bucket-owner
enforcement, versioning, SSE-S3 (`AES256`), TLS-only access, and
`prevent_destroy`. It also creates a DynamoDB `LockID` table with point-in-time
recovery, server-side encryption, deletion protection, and `prevent_destroy`.
No lifecycle expiration is configured, so state versions remain available for
recovery.

The bucket and lock-table names are parameters, defaulting to:

- `discernive-production-tfstate-123456789012`
- `discernive-production-tf-lock`

## Bootstrap

Use AWS credentials for account `123456789012` in `us-east-1`:

```sh
terraform init -backend=false
terraform plan
terraform apply
```

After the reviewed apply, initialize the parent production root using this
root's outputs:

```sh
terraform -chdir=.. init -reconfigure \
  -backend-config="bucket=$(terraform output -raw state_bucket_name)" \
  -backend-config="key=$(terraform output -raw production_state_key)" \
  -backend-config="region=$(terraform output -raw aws_region)" \
  -backend-config="dynamodb_table=$(terraform output -raw lock_table_name)" \
  -backend-config="encrypt=true"
```

Then run the parent root's `terraform plan` with its required production
inputs. Never apply either root without review and explicit operator approval.

## Validation

```sh
terraform fmt -check
terraform init -backend=false
terraform validate
```
